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

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type A2aTestEnvironment, createA2aTestEnvironment, createA2aTestKeys } from "../a2a.test-helpers.js";
import { resetA2aPairingDecoysForTests } from "./pairing-decoy.js";
import { a2aHttpHandler, resetA2aPairingRateLimitForTests } from "./pairing-route.js";
import { signA2aRequest } from "../request-auth.js";
import { ensureSelfA2aPeer } from "../service.js";
import { createA2aGrant } from "../store/grants.js";
import { listA2aPeers, upsertA2aPeer } from "../store/peers.js";
import { upsertA2aPublishedAgent } from "../store/publications.js";
import { A2A_PAIRING_WIRE_VERSION } from "../contract.js";
import { mintA2aShareToken } from "../share-token.js";
import { generateA2aPairingCodeSalt } from "../pairing-code.js";
import { a2aSasCommitment, generateA2aSasKeyPair } from "../pairing/sas.js";
import { deleteA2aPairingRequest, listA2aPairingRequests } from "../store/pairing-requests.js";
import { pruneUnapprovedA2aPeers } from "../store/peers.js";
import { setA2aPairingNoticeSinkForTests } from "../pairing/notices.js";
import { clearConfigCache } from "../../config/io.js";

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
  resetA2aPairingRateLimitForTests();
  // The decoy table outlives a case the way the rate limiter does: both are
  // module state, and a case that inherited either would pass for the wrong
  // reason.
  resetA2aPairingDecoysForTests();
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

/**
 * A requester's half of an exchange: the salt and a commitment to a fresh
 * ephemeral key. The code does not exist yet -- both sides derive it once this
 * side reveals, which only the pairing flow does.
 */
function commitment(): { codeSalt: string; sasCommitment: string } {
  return {
    codeSalt: generateA2aPairingCodeSalt(),
    sasCommitment: a2aSasCommitment(generateA2aSasKeyPair().publicKey),
  };
}

type RouteReply = Record<string, unknown>;

async function post(path: string, keys: Keys, body: unknown): Promise<{ status: number; body: RouteReply }> {
  const url = `${origin}${path}`;
  const raw = JSON.stringify({ v: A2A_PAIRING_WIRE_VERSION, ...(body as Record<string, unknown>) });
  const headers = await signA2aRequest({
    method: "POST",
    url,
    body: raw,
    keyId: keys.keyId,
    privateKeyPem: keys.privateKeyPem,
  });
  const response = await fetch(url, { method: "POST", headers, body: raw });
  const text = await response.text();
  return { status: response.status, body: text ? (JSON.parse(text) as RouteReply) : {} };
}

/**
 * Publish one of this instance's agents, the way `a2a.publish` does -- with a
 * share token, because that is what the wire addresses a publication by now.
 */
async function publish(hostAgentId: string, displayName?: string) {
  const self = await ensureSelfA2aPeer();
  if (!self.ok) {
    throw new Error("the test instance has no identity");
  }
  return await upsertA2aPublishedAgent({
    hostPeerId: self.peer.peerId,
    hostAgentId,
    shareToken: mintA2aShareToken(),
    ...(displayName ? { displayName } : {}),
  });
}

/** A token in the right shape that nothing here has published. */
function unknownShareToken(): string {
  return mintA2aShareToken();
}

/**
 * The route's limiter behind a reverse proxy, which is how the operator's
 * instances run.
 *
 * `req.socket.remoteAddress` is the PROXY there, so every caller in the world
 * shared one bucket: ten requests a minute from anywhere took pairing offline
 * for everybody, from an unauthenticated position. This route charges every
 * request, not only the failures, so it reached the wall faster than the
 * protocol route did. Found by the independent review of chunk B (F2), on the
 * protocol route; the same mistake was here.
 */
describe("the pairing route's rate limit behind a proxy", () => {
  function trustLoopbackProxy(): void {
    fs.writeFileSync(
      path.join(env.directory, "easy.json"),
      `${JSON.stringify({ agents: { list: [] }, gateway: { trustedProxies: ["127.0.0.1"] } })}\n`,
    );
    clearConfigCache();
  }

  async function probe(forwardedFor: string): Promise<number> {
    const keys = createA2aTestKeys();
    const url = `${origin}/__a2a__/pair/status`;
    const raw = JSON.stringify({
      v: A2A_PAIRING_WIRE_VERSION,
      publicKey: keys.publicKey,
      requestId: "00000000-0000-4000-8000-000000000000",
      // A well-formed body naming a token nothing published, so the only thing
      // that can refuse this probe is the limiter: a body the route reads as
      // malformed would answer 400 and the case would pass without ever
      // reaching the bucket it is about.
      shareToken: unknownShareToken(),
    });
    const headers = await signA2aRequest({
      method: "POST",
      url,
      body: raw,
      keyId: keys.keyId,
      privateKeyPem: keys.privateKeyPem,
    });
    const response = await fetch(url, {
      method: "POST",
      headers: { ...headers, "x-forwarded-for": forwardedFor },
      body: raw,
    });
    await response.text();
    return response.status;
  }

  it("locks out the address that spent the attempts and nobody else", async () => {
    trustLoopbackProxy();
    let lockedOut = false;
    for (let attempt = 0; attempt < 12 && !lockedOut; attempt += 1) {
      lockedOut = (await probe("10.0.0.1")) === 429;
    }
    expect(lockedOut, "the first caller was never locked out, so this proves nothing").toBe(true);

    expect(await probe("10.0.0.2")).not.toBe(429);
  });
});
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
      shareToken: secretary.shareToken,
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
      shareToken: researcher.shareToken,
    });
    expect(reply.body).toMatchObject({ state: "approved", hostAgentId: "researcher" });
    // AND NO NAME. It used to ride here, which made this reply a second owner
    // of a fact the share card owns; the importer refreshes the whole profile
    // from the card instead.
    expect(reply.body.displayName).toBeUndefined();
  });

  it("answers pending while the request the caller quoted is live", async () => {
    const peerKeys = createA2aTestKeys();
    const researcher = await publish("researcher", "Rae");
    const requested = await post("/__a2a__/pair/request", peerKeys, {
      publicKey: peerKeys.publicKey,
      shareToken: researcher.shareToken,
      ...commitment(),
    });
    expect(requested.status).toBe(200);

    const reply = await post("/__a2a__/pair/status", peerKeys, {
      publicKey: peerKeys.publicKey,
      requestId: requested.body.requestId,
      shareToken: researcher.shareToken,
    });
    expect(reply.body).toMatchObject({ state: "pending", hostAgentId: "researcher" });
  });

  it("tells an unknown peer nothing", async () => {
    const researcher = await publish("researcher", "Rae");
    const stranger = createA2aTestKeys();
    const reply = await post("/__a2a__/pair/status", stranger, {
      publicKey: stranger.publicKey,
      requestId: "00000000-0000-4000-8000-000000000000",
      shareToken: researcher.shareToken,
    });
    expect(reply.body.state).toBe("unknown");
    expect(reply.body.hostAgentId).toBe("");
  });
});

describe("POST /__a2a__/pair/request", () => {
  it("does not say whether a share token names anything", async () => {
    const researcher = await publish("researcher", "Rae");
    const known = createA2aTestKeys();
    const stranger = createA2aTestKeys();
    const onPublished = await post("/__a2a__/pair/request", known, {
      publicKey: known.publicKey,
      shareToken: researcher.shareToken,
      ...commitment(),
    });
    const onNothing = await post("/__a2a__/pair/request", stranger, {
      publicKey: stranger.publicKey,
      shareToken: unknownShareToken(),
      ...commitment(),
    });
    // Before a person has approved anything, the two must be one answer: the
    // status, the shape and the fields. Only the owner's own page knows which
    // of its links are live -- which now matters for a ROTATED link, whose
    // former holder must not learn from the refusal that it was rotated.
    expect(onNothing.status).toBe(onPublished.status);
    expect(Object.keys(onNothing.body).toSorted()).toEqual(Object.keys(onPublished.body).toSorted());
    // And the decoy names an agent, because a real reply does and an empty
    // string would be the tell the 409 used to be.
    expect(typeof onNothing.body.hostAgentId).toBe("string");
    expect(String(onNothing.body.hostAgentId).length).toBeGreaterThan(0);
  });

  // THE SECOND ORACLE, and the one the shape check above cannot see because it
  // probes two DIFFERENT names once each.
  it("answers a repeated probe the same way whether the token names anything or not", async () => {
    const researcher = await publish("researcher", "Rae");
    const asker = createA2aTestKeys();
    const stranger = createA2aTestKeys();
    const ghost = unknownShareToken();
    const body = (keys: ReturnType<typeof createA2aTestKeys>, shareToken: string | undefined) => ({
      publicKey: keys.publicKey,
      shareToken,
      ...commitment(),
    });

    // The SAME signed body twice, which is what a prober sends.
    const publishedFirst = await post("/__a2a__/pair/request", asker, body(asker, researcher.shareToken));
    const publishedAgain = await post("/__a2a__/pair/request", asker, body(asker, researcher.shareToken));
    const decoyFirst = await post("/__a2a__/pair/request", stranger, body(stranger, ghost));
    const decoyAgain = await post("/__a2a__/pair/request", stranger, body(stranger, ghost));

    // A real publication dedups: same request id, same expiry, same
    // contribution. The decoy minted fresh ones every time, so three stable
    // values meant "published" and three fresh ones meant "not" -- two probes
    // per name, inside the ten-a-minute budget. Measured by the independent
    // review of the key binding.
    for (const field of ["requestId", "expiresAtMs", "ephemeralPublicKey"] as const) {
      expect(publishedAgain.body[field], `a published agent moved its ${field}`).toEqual(
        publishedFirst.body[field],
      );
      expect(decoyAgain.body[field], `the decoy's ${field} is a tell`).toEqual(decoyFirst.body[field]);
    }
    // And still nothing behind the decoy.
    expect(listA2aPeers().some((peer) => peer.keyId === stranger.keyId)).toBe(false);
  });

  it("gives a different caller a different decoy, as a real request would", async () => {
    const one = createA2aTestKeys();
    const two = createA2aTestKeys();
    const ghost = unknownShareToken();
    const first = await post("/__a2a__/pair/request", one, {
      publicKey: one.publicKey,
      shareToken: ghost,
      ...commitment(),
    });
    const second = await post("/__a2a__/pair/request", two, {
      publicKey: two.publicKey,
      shareToken: ghost,
      ...commitment(),
    });
    // Remembering must be per (caller, agent), like the dedup it imitates. One
    // decoy shared between callers would be a tell in the other direction:
    // two strangers cannot be handed one instance's single answer.
    expect(second.body.requestId).not.toBe(first.body.requestId);
    expect(second.body.ephemeralPublicKey).not.toBe(first.body.ephemeralPublicKey);
  });

  it("records nothing for a token it does not know", async () => {
    await publish("researcher", "Rae");
    const before = { peers: listA2aPeers().length, requests: listA2aPairingRequests().length };
    const stranger = createA2aTestKeys();
    await post("/__a2a__/pair/request", stranger, {
      publicKey: stranger.publicKey,
      shareToken: unknownShareToken(),
      ...commitment(),
    });
    // The reply above is indistinguishable from a real one. Behind it, nothing
    // was written: an answer a stranger cannot tell apart is worth nothing if
    // the row it creates is the tell.
    expect(listA2aPeers().length).toBe(before.peers);
    expect(listA2aPairingRequests().length).toBe(before.requests);
  });

  it("stops answering a caller that probes it in a loop", async () => {
    const researcher = await publish("researcher", "Rae");
    const statuses: number[] = [];
    for (let index = 0; index < 14; index += 1) {
      const keys = createA2aTestKeys();
      const reply = await post("/__a2a__/pair/request", keys, {
        publicKey: keys.publicKey,
        shareToken: researcher.shareToken,
        ...commitment(),
      });
      statuses.push(reply.status);
    }
    // Fourteen fresh keypairs from one address: a stranger minting an identity
    // per probe is the shape this defends against, so the counter is the
    // address and not the key.
    expect(statuses.filter((status) => status === 429).length).toBeGreaterThan(0);
    // And the table stops growing when the answers stop.
    expect(listA2aPeers().length).toBeLessThan(14);
  });

  it("keeps no peer row once an unapproved request has gone", async () => {
    const researcher = await publish("researcher", "Rae");
    const keys = createA2aTestKeys();
    const requested = await post("/__a2a__/pair/request", keys, {
      publicKey: keys.publicKey,
      shareToken: researcher.shareToken,
      ...commitment(),
    });
    expect(listA2aPeers().some((peer) => peer.keyId === keys.keyId)).toBe(true);

    // The request expires. A peer row is a name for a key, and a name nobody
    // approved and nothing references is not worth keeping.
    await deleteA2aPairingRequest(String(requested.body.requestId));
    await pruneUnapprovedA2aPeers();
    expect(listA2aPeers().some((peer) => peer.keyId === keys.keyId)).toBe(false);
  });

  it("does not fire a second card while the same peer is already waiting", async () => {
    const researcher = await publish("researcher", "Rae");
    const secretary = await publish("secretary");
    const keys = createA2aTestKeys();
    const notices: string[] = [];
    const unhook = setA2aPairingNoticeSinkForTests((notice) => notices.push(notice.kind));
    try {
      for (const shareToken of [researcher.shareToken, secretary.shareToken]) {
        await post("/__a2a__/pair/request", keys, {
          publicKey: keys.publicKey,
          shareToken,
          ...commitment(),
        });
      }
    } finally {
      unhook();
    }
    // One peer, two agents, one card: the operator is told somebody is waiting,
    // not told once per thing they asked for.
    expect(notices).toEqual(["requested"]);
  });

  it("refuses a pairing wire it does not speak, by name", async () => {
    await publish("researcher", "Rae");
    const keys = createA2aTestKeys();
    const url = `${origin}/__a2a__/pair/request`;
    const raw = JSON.stringify({
      v: A2A_PAIRING_WIRE_VERSION + 97,
      publicKey: keys.publicKey,
      shareToken: unknownShareToken(),
      ...commitment(),
    });
    const headers = await signA2aRequest({
      method: "POST",
      url,
      body: raw,
      keyId: keys.keyId,
      privateKeyPem: keys.privateKeyPem,
    });
    const response = await fetch(url, { method: "POST", headers, body: raw });
    // A version this build does not know is told so by name. Before this the
    // wire carried no version at all, so an instance a release ahead got
    // `malformed_body` about a field it had never heard of -- or worse, was
    // understood well enough to be wrong.
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "unsupported_wire_version" });
  });

  it("delivers its refusal for a body that is too large", async () => {
    await publish("researcher", "Rae");
    const keys = createA2aTestKeys();
    const reply = await post("/__a2a__/pair/request", keys, {
      publicKey: keys.publicKey,
      shareToken: unknownShareToken(),
      ...commitment(),
      padding: "x".repeat(32 * 1024),
    });
    // The limit worked before this and the refusal did not: the socket was
    // destroyed in the same tick the promise resolved, so the caller saw an
    // empty status line and undici reported "other side closed".
    expect(reply.status).toBe(413);
    expect(reply.body).toMatchObject({ error: "body_too_large" });
  });
});
