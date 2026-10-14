/**
 * The three peer endpoints, over a real socket, as a peer speaks to them.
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
import { A2A_INCOMING_GRANT_DIRECTION } from "../../canon/a2a-grant-state.js";
import { clearConfigCache } from "../../config/io.js";
import { type A2aTestEnvironment, createA2aTestEnvironment, createA2aTestKeys } from "../a2a.test-helpers.js";
import { A2A_PAIRING_WIRE_VERSION } from "../contract.js";
import { A2A_PAIRING_CODE_MAX_ATTEMPTS, generateA2aPairingSecret } from "../pairing-code.js";
import { A2A_PAIRING_SCOPE } from "../pairing/authz.js";
import { approveIncomingPairingRequest } from "../pairing/incoming.js";
import { setA2aPairingNoticeSinkForTests } from "../pairing/notices.js";
import { a2aPairingProof, a2aPairingProofMatches, type A2aPairingProofTranscript } from "../pairing/proof.js";
import { A2A_NONCE_RETENTION_MS, signA2aRequest } from "../request-auth.js";
import { ensureSelfA2aPeer } from "../service.js";
import { mintA2aShareToken } from "../share-token.js";
import { createA2aGrant, listA2aGrants } from "../store/grants.js";
import { deleteA2aPairingRequest, getA2aPairingRequest, listA2aPairingRequests } from "../store/pairing-requests.js";
import { listA2aPeers, upsertA2aPeer } from "../store/peers.js";
import { pruneUnapprovedA2aPeers } from "../store/peers.js";
import { upsertA2aPublishedAgent } from "../store/publications.js";
import { db } from "../store/rows.js";
import { resetA2aPairingDecoysForTests } from "./pairing-decoy.js";
import { A2A_PAIRING_MAX_NONCE_CHARS, a2aHttpHandler, resetA2aPairingRateLimitForTests } from "./pairing-route.js";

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
  previousPublicUrl = process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL;
  process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL = origin;
});

afterEach(() => {
  if (previousPublicUrl === undefined) {
    delete process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL;
  } else {
    process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL = previousPublicUrl;
  }
  env.dispose();
});

type Keys = ReturnType<typeof createA2aTestKeys>;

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

/** The same, keeping the status line's headers, for a case that compares whole answers. */
async function postRaw(
  path: string,
  keys: Keys,
  body: unknown,
): Promise<{ status: number; text: string; headers: string[] }> {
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
  return {
    status: response.status,
    text: await response.text(),
    // Names and values, minus the one header that is the clock.
    headers: [...response.headers.entries()]
      .filter(([name]) => name !== "date")
      .map(([name, value]) => `${name}: ${value}`)
      .toSorted(),
  };
}

/**
 * What the ASKING installation does, over the socket: ask, then prove it holds
 * a secret it minted. The transcript is built from what the owner's REPLY said,
 * which is all an asking side has.
 */
async function ask(keys: Keys, shareToken: string, options?: { returnOrigin?: string }) {
  const requested = await post("/__a2a__/pair/request", keys, {
    publicKey: keys.publicKey,
    shareToken,
    ...(options?.returnOrigin ? { returnOrigin: options.returnOrigin } : {}),
  });
  const secret = generateA2aPairingSecret();
  const seen: Omit<A2aPairingProofTranscript, "role"> = {
    wireVersion: A2A_PAIRING_WIRE_VERSION,
    requesterPublicKey: keys.publicKey,
    ownerPublicKey: String(requested.body.peerPublicKey),
    requestId: String(requested.body.requestId),
    shareToken,
    hostAgentId: String(requested.body.hostAgentId),
    returnOrigin: options?.returnOrigin ?? "",
  };
  const proved = await post("/__a2a__/pair/prove", keys, {
    publicKey: keys.publicKey,
    requestId: seen.requestId,
    shareToken,
    proof: a2aPairingProof({ secret, transcript: { role: "requester", ...seen } }),
  });
  return { requested, proved, secret, seen, requestId: seen.requestId };
}

/** The owner's person enters a code on their own page. */
async function enter(requestId: string, code: string) {
  return await approveIncomingPairingRequest({
    requestId,
    code,
    caller: { kind: "human", role: "operator", scopes: [A2A_PAIRING_SCOPE] },
  });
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
      path.join(env.directory, "1p.json"),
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

describe("the honest asker's poll, and what the limiter still charges", () => {
  // The Connections page asks `pair/status` every five seconds while a code is
  // on screen. Every pairing call used to be charged on arrival, ten a minute,
  // so an HONEST asker spent its allowance on the request, the prove and eight
  // beats, and the ninth, about forty seconds in and long before a friend had
  // typed anything, was 429: the row said the other instance had refused, for a
  // pairing nobody had got wrong (the independent review of wire 4 measured
  // `200 x8, 429 x4`). A status call that is signed, well formed and about the
  // caller's OWN request is not an attempt at anything.
  async function beat(keys: Keys, requestId: string, shareToken: string) {
    return await post("/__a2a__/pair/status", keys, { publicKey: keys.publicKey, requestId, shareToken });
  }

  it("answers twelve beats in a row, after a request and a prove, without refusing one", async () => {
    const asker = createA2aTestKeys();
    const researcher = await publish("researcher", "Rae");
    const token = researcher.shareToken ?? "";
    const asked = await ask(asker, token);
    expect(asked.proved.body).toMatchObject({ state: "waiting" });

    const beats: number[] = [];
    for (let index = 0; index < 12; index += 1) {
      const reply = await beat(asker, asked.requestId, token);
      beats.push(reply.status);
      expect(reply.body).toMatchObject({ state: "pending", hostAgentId: "researcher" });
    }
    expect(beats).toEqual(Array.from({ length: 12 }, () => 200));
  });

  it("answers the approved beats as freely, with the owner's proof on each", async () => {
    const asker = createA2aTestKeys();
    const researcher = await publish("researcher", "Rae");
    const token = researcher.shareToken ?? "";
    const asked = await ask(asker, token);
    expect((await enter(asked.requestId, asked.secret)).ok).toBe(true);

    for (let index = 0; index < 12; index += 1) {
      const reply = await beat(asker, asked.requestId, token);
      expect(reply.status).toBe(200);
      expect(reply.body.state).toBe("approved");
      expect(typeof reply.body.proof).toBe("string");
    }
  });

  it("still charges a status call that is NOT about the caller's own request, and locks that address out", async () => {
    // The exemption is one exit wide. A peer with a row of its own that asks
    // about ids it does not own is probing, and is counted as before.
    const asker = createA2aTestKeys();
    const researcher = await publish("researcher", "Rae");
    const token = researcher.shareToken ?? "";
    await ask(asker, token);

    const statuses: number[] = [];
    for (let index = 0; index < 12; index += 1) {
      const reply = await beat(asker, `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`, token);
      statuses.push(reply.status);
      if (reply.status === 200) {
        expect(reply.body.state).toBe("unknown");
      }
    }
    expect(statuses.filter((status) => status === 429).length).toBeGreaterThan(0);
  });

  it("still charges a status call it REFUSES, so a caller that cannot sign is locked out", async () => {
    // Nothing is charged on a status call's arrival, so each refusal has to
    // charge for itself or a stranger gets an unmetered signature oracle. Here
    // the body presents one key and the signature is another's.
    const asker = createA2aTestKeys();
    const other = createA2aTestKeys();
    const researcher = await publish("researcher", "Rae");
    const statuses: number[] = [];
    for (let index = 0; index < 12; index += 1) {
      const reply = await post("/__a2a__/pair/status", asker, {
        publicKey: other.publicKey,
        requestId: "00000000-0000-4000-8000-000000000000",
        shareToken: researcher.shareToken,
      });
      statuses.push(reply.status);
    }
    expect(statuses[0]).toBe(401);
    expect(statuses.filter((status) => status === 429).length).toBeGreaterThan(0);
  });

  it("still charges every prove on arrival, accepted or not, so a caller that only ever proves is locked out", async () => {
    const asker = createA2aTestKeys();
    const researcher = await publish("researcher", "Rae");
    const token = researcher.shareToken ?? "";
    const asked = await ask(asker, token);
    const statuses: number[] = [];
    for (let index = 0; index < 12; index += 1) {
      const reply = await post("/__a2a__/pair/prove", asker, {
        publicKey: asker.publicKey,
        requestId: asked.requestId,
        shareToken: token,
        proof: a2aPairingProof({ secret: asked.secret, transcript: { role: "requester", ...asked.seen } }),
      });
      statuses.push(reply.status);
    }
    expect(statuses[0]).toBe(200);
    expect(statuses.filter((status) => status === 429).length).toBeGreaterThan(0);
  });

  it("still charges every request on arrival, so a caller that only ever asks is locked out", async () => {
    const asker = createA2aTestKeys();
    const researcher = await publish("researcher", "Rae");
    const statuses: number[] = [];
    for (let index = 0; index < 12; index += 1) {
      const reply = await post("/__a2a__/pair/request", asker, {
        publicKey: asker.publicKey,
        shareToken: researcher.shareToken,
      });
      statuses.push(reply.status);
    }
    expect(statuses.filter((status) => status === 429).length).toBeGreaterThan(0);
  });

  it("resets nothing: wrong codes between honest beats are still counted, and the last one ends the request", async () => {
    // The counts that protect the secret are not this limiter's and an honest
    // beat must not touch them: a wrong code is counted on the owner's row and
    // the row is burned on the last. (The asking side's count of unproved
    // `approved` answers is pinned where it lives, in `pairing/outgoing.test.ts`
    // and `pairing/outgoing.forged-link.test.ts`.)
    const asker = createA2aTestKeys();
    const researcher = await publish("researcher", "Rae");
    const token = researcher.shareToken ?? "";
    const asked = await ask(asker, token);
    const wrong = generateA2aPairingSecret();

    for (let attempt = 1; attempt <= A2A_PAIRING_CODE_MAX_ATTEMPTS; attempt += 1) {
      expect((await beat(asker, asked.requestId, token)).status).toBe(200);
      // The last wrong code is said differently, because it is the one that
      // ends the request: the owner's person is told they have used them all.
      expect(await enter(asked.requestId, wrong)).toMatchObject({
        ok: false,
        reason: attempt < A2A_PAIRING_CODE_MAX_ATTEMPTS ? "invalid_code" : "too_many_attempts",
      });
      const row = getA2aPairingRequest(asked.requestId);
      if (attempt < A2A_PAIRING_CODE_MAX_ATTEMPTS) {
        expect(row?.attempts).toBe(attempt);
      } else {
        expect(row).toBeNull();
      }
    }
    // The RIGHT code is too late now, and the beat reads as any gone request.
    expect((await enter(asked.requestId, asked.secret)).ok).toBe(false);
    expect((await beat(asker, asked.requestId, token)).body.state).toBe("unknown");
    expect(listA2aGrants({ direction: A2A_INCOMING_GRANT_DIRECTION })).toHaveLength(0);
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
    });
    const onNothing = await post("/__a2a__/pair/request", stranger, {
      publicKey: stranger.publicKey,
      shareToken: unknownShareToken(),
    });
    // Before a person has approved anything, the two must be one answer: the
    // status, the shape and the fields. Only the owner's own page knows which
    // of its links are live -- which now matters for a ROTATED link, whose
    // former holder must not learn from the refusal that it was rotated.
    expect(onNothing.status).toBe(onPublished.status);
    expect(Object.keys(onNothing.body).toSorted()).toEqual(Object.keys(onPublished.body).toSorted());
    // Four fields and the version, and NOTHING of a code: under pairing wire 4
    // the owner contributes its request id and its key, and no ephemeral.
    expect(Object.keys(onPublished.body).toSorted()).toEqual([
      "expiresAtMs",
      "hostAgentId",
      "peerPublicKey",
      "requestId",
      "v",
    ]);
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
    });

    // The SAME signed body twice, which is what a prober sends.
    const publishedFirst = await post("/__a2a__/pair/request", asker, body(asker, researcher.shareToken));
    const publishedAgain = await post("/__a2a__/pair/request", asker, body(asker, researcher.shareToken));
    const decoyFirst = await post("/__a2a__/pair/request", stranger, body(stranger, ghost));
    const decoyAgain = await post("/__a2a__/pair/request", stranger, body(stranger, ghost));

    // A real publication dedups: same request id, same expiry. The decoy
    // minted fresh ones every time, so stable values meant "published" and
    // fresh ones meant "not" -- two probes per name, inside the ten-a-minute
    // budget. Measured by the independent review of the key binding.
    for (const field of ["requestId", "expiresAtMs", "hostAgentId"] as const) {
      expect(publishedAgain.body[field], `a published agent moved its ${field}`).toEqual(publishedFirst.body[field]);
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
    });
    const second = await post("/__a2a__/pair/request", two, {
      publicKey: two.publicKey,
      shareToken: ghost,
    });
    // Remembering must be per (caller, agent), like the dedup it imitates. One
    // decoy shared between callers would be a tell in the other direction:
    // two strangers cannot be handed one instance's single answer.
    expect(second.body.requestId).not.toBe(first.body.requestId);
    expect(second.body.hostAgentId).not.toBe(first.body.hostAgentId);
  });

  it("records nothing for a token it does not know", async () => {
    await publish("researcher", "Rae");
    const before = { peers: listA2aPeers().length, requests: listA2aPairingRequests().length };
    const stranger = createA2aTestKeys();
    await post("/__a2a__/pair/request", stranger, {
      publicKey: stranger.publicKey,
      shareToken: unknownShareToken(),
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

  it("takes an older asker's label and ignores it, because it named THIS instance", async () => {
    // An asker from before the label stopped crossing still sends its person's
    // word for us. Stored as the asker's name, it made two instances paired
    // both ways call each other by the same word.
    const researcher = await publish("researcher", "Rae");
    const keys = createA2aTestKeys();
    const notices: string[] = [];
    const unhook = setA2aPairingNoticeSinkForTests((notice) => notices.push(notice.peerLabel));
    try {
      const requested = await post("/__a2a__/pair/request", keys, {
        publicKey: keys.publicKey,
        label: "Test",
        shareToken: researcher.shareToken,
        returnOrigin: "https://asker.example",
      });
      expect(requested.status).toBe(200);
    } finally {
      unhook();
    }

    const asker = listA2aPeers().find((peer) => peer.keyId === keys.keyId);
    expect(asker).toBeDefined();
    expect(asker?.label).toBeUndefined();
    // Named by where it asked to be called back, which is what the page shows too.
    expect(notices).toEqual(["asker.example"]);
  });

  it("keeps no peer row once an unapproved request has gone", async () => {
    const researcher = await publish("researcher", "Rae");
    const keys = createA2aTestKeys();
    const requested = await post("/__a2a__/pair/request", keys, {
      publicKey: keys.publicKey,
      shareToken: researcher.shareToken,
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
        });
      }
    } finally {
      unhook();
    }
    // One peer, two agents, one card: the operator is told somebody is waiting,
    // not told once per thing they asked for.
    expect(notices).toEqual(["requested"]);
  });

  it("refuses a pairing wire it does not speak, by name, on all three calls", async () => {
    await publish("researcher", "Rae");
    const keys = createA2aTestKeys();
    // A version this build does not know is told so by name. Before the wire
    // carried one, an instance a release ahead got `malformed_body` about a
    // field it had never heard of -- or worse, was understood well enough to be
    // wrong. WIRE 3 IS ONE OF THEM NOW, and it is the one that matters: a wire 3
    // `approved` carries no proof, and a wire 3 body carries a commitment to a
    // code this build no longer derives. A clean cut, both ways.
    for (const version of [3, A2A_PAIRING_WIRE_VERSION + 97]) {
      for (const path of ["request", "prove", "status"]) {
        const refused = await postRaw(`/__a2a__/pair/${path}`, keys, {
          v: version,
          publicKey: keys.publicKey,
          shareToken: unknownShareToken(),
          requestId: "00000000-0000-4000-8000-000000000000",
          proof: "p",
          // What a wire 3 requester really sent.
          codeSalt: "salt",
          sasCommitment: "commit",
        });
        expect(refused.status, `${path} at wire ${version}`).toBe(400);
        expect(JSON.parse(refused.text)).toEqual({ error: "unsupported_wire_version" });
      }
    }
    expect(A2A_PAIRING_WIRE_VERSION).toBe(4);
    expect(listA2aPairingRequests()).toEqual([]);
  });

  it("no longer answers the wire 3 reveal at all", async () => {
    const keys = createA2aTestKeys();
    const gone = await postRaw("/__a2a__/pair/reveal", keys, {
      v: A2A_PAIRING_WIRE_VERSION,
      publicKey: keys.publicKey,
    });
    expect(gone.status).toBe(404);
  });

  it("delivers its refusal for a body that is too large", async () => {
    await publish("researcher", "Rae");
    const keys = createA2aTestKeys();
    const reply = await post("/__a2a__/pair/request", keys, {
      publicKey: keys.publicKey,
      shareToken: unknownShareToken(),
      padding: "x".repeat(32 * 1024),
    });
    // The limit worked before this and the refusal did not: the socket was
    // destroyed in the same tick the promise resolved, so the caller saw an
    // empty status line and undici reported "other side closed".
    expect(reply.status).toBe(413);
    expect(reply.body).toMatchObject({ error: "body_too_large" });
  });
});

describe("POST /__a2a__/pair/prove", () => {
  it("keeps the asking side's proof and says a person has to act", async () => {
    const researcher = await publish("researcher", "Rae");
    const keys = createA2aTestKeys();
    const asked = await ask(keys, researcher.shareToken ?? "");
    expect(asked.proved.status).toBe(200);
    expect(asked.proved.body).toEqual({ v: A2A_PAIRING_WIRE_VERSION, state: "waiting" });
    const row = getA2aPairingRequest(asked.requestId);
    expect(row?.requesterProof).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // The owner holds a MAC. It does not hold the secret, in any spelling.
    expect(JSON.stringify(row)).not.toContain(asked.secret);
  });

  it("gives ONE answer, in status, headers and body, to everything that is not this peer's live pending request", async () => {
    const researcher = await publish("researcher", "Rae");
    const secretary = await publish("secretary");
    const keys = createA2aTestKeys();
    const other = createA2aTestKeys();
    const mine = await ask(keys, researcher.shareToken ?? "");
    const theirs = await ask(other, researcher.shareToken ?? "");
    const spent = await ask(keys, secretary.shareToken ?? "");
    expect((await enter(spent.requestId, spent.secret)).ok).toBe(true);

    // The limiter counts every request from an address, and the setup above
    // spent six of ten. It is not what this case is about.
    resetA2aPairingRateLimitForTests();
    const proof = a2aPairingProof({
      secret: generateA2aPairingSecret(),
      transcript: { role: "requester", ...mine.seen },
    });
    const body = (requestId: string, shareToken: string | undefined) => ({
      v: A2A_PAIRING_WIRE_VERSION,
      publicKey: keys.publicKey,
      requestId,
      shareToken,
      proof,
    });
    const answers = [
      // An id that never existed.
      await postRaw("/__a2a__/pair/prove", keys, body("00000000-0000-4000-8000-000000000000", researcher.shareToken)),
      // A live request, of ANOTHER peer's.
      await postRaw("/__a2a__/pair/prove", keys, body(theirs.requestId, researcher.shareToken)),
      // Our own live request, named with another publication's token.
      await postRaw("/__a2a__/pair/prove", keys, body(mine.requestId, secretary.shareToken)),
      // Our own request, already approved.
      await postRaw("/__a2a__/pair/prove", keys, body(spent.requestId, secretary.shareToken)),
    ];
    for (const answer of answers) {
      expect(answer).toEqual(answers[0]);
    }
    expect(answers[0].status).toBe(200);
    expect(JSON.parse(answers[0].text)).toEqual({ v: A2A_PAIRING_WIRE_VERSION, state: "unknown" });
    // And none of them wrote anything: the other peer's proof, and both of the
    // approved request's, are what they were.
    expect(getA2aPairingRequest(theirs.requestId)?.requesterProof).not.toBe(proof);
    expect(getA2aPairingRequest(spent.requestId)?.requesterProof).not.toBe(proof);
    expect((await enter(theirs.requestId, theirs.secret)).ok).toBe(true);
  });

  it("refuses a proof that is not the shape of one the same way whether or not the request exists", async () => {
    const researcher = await publish("researcher", "Rae");
    const keys = createA2aTestKeys();
    const mine = await ask(keys, researcher.shareToken ?? "");
    resetA2aPairingRateLimitForTests();
    const answers = [];
    for (const requestId of [mine.requestId, "00000000-0000-4000-8000-000000000000"]) {
      for (const proof of ["", "not-a-mac", "A".repeat(44), 7]) {
        answers.push(
          await postRaw("/__a2a__/pair/prove", keys, {
            v: A2A_PAIRING_WIRE_VERSION,
            publicKey: keys.publicKey,
            requestId,
            shareToken: researcher.shareToken,
            proof,
          }),
        );
      }
    }
    for (const answer of answers) {
      expect(answer).toEqual(answers[0]);
    }
    expect(answers[0].status).toBe(400);
    expect(JSON.parse(answers[0].text)).toEqual({ error: "malformed_body" });
    // The proof that was really there is untouched, and still approves.
    expect((await enter(mine.requestId, mine.secret)).ok).toBe(true);
  });
});

describe("what the friend's correct code is bound to, over the real route", () => {
  // Adopted from the independent review of wire 4. Dropping the requester's key
  // or the share token from the proof's input left every BEHAVIOUR test green:
  // only `pairing/proof.test.ts`, which compares MACs, noticed. These two say
  // what each field is for in terms a person would recognise, against the real
  // owner half behind a real socket.
  it("is refused on a request a MIDDLE re-signed under its own key, and granted on the asker's own", async () => {
    const researcher = await publish("researcher", "Rae");
    const token = researcher.shareToken ?? "";
    const asker = createA2aTestKeys();
    const middle = createA2aTestKeys();
    const secret = generateA2aPairingSecret();

    // The middle cannot sign as the asker, so the owner's row is the MIDDLE's.
    // Everything else it relays untouched, both ways, including the asker's
    // proof, which was made over the pairing as the ASKER sees it: its own key.
    const viaMiddle = await post("/__a2a__/pair/request", middle, { publicKey: middle.publicKey, shareToken: token });
    const asAskerSeesIt: Omit<A2aPairingProofTranscript, "role"> = {
      wireVersion: A2A_PAIRING_WIRE_VERSION,
      requesterPublicKey: asker.publicKey,
      ownerPublicKey: String(viaMiddle.body.peerPublicKey),
      requestId: String(viaMiddle.body.requestId),
      shareToken: token,
      hostAgentId: String(viaMiddle.body.hostAgentId),
      returnOrigin: "",
    };
    const relayed = await post("/__a2a__/pair/prove", middle, {
      publicKey: middle.publicKey,
      requestId: asAskerSeesIt.requestId,
      shareToken: token,
      proof: a2aPairingProof({ secret, transcript: { role: "requester", ...asAskerSeesIt } }),
    });
    expect(relayed.body).toMatchObject({ state: "waiting" });

    // The friend enters the RIGHT code, on the only row there is.
    expect(await enter(asAskerSeesIt.requestId, secret)).toMatchObject({ ok: false, reason: "invalid_code" });
    expect(getA2aPairingRequest(asAskerSeesIt.requestId)?.attempts).toBe(1);
    expect(listA2aGrants({ direction: A2A_INCOMING_GRANT_DIRECTION })).toHaveLength(0);

    // THE CONTROL: the asker itself, the same code, the same everything but who signed.
    const direct = await post("/__a2a__/pair/request", asker, { publicKey: asker.publicKey, shareToken: token });
    await post("/__a2a__/pair/prove", asker, {
      publicKey: asker.publicKey,
      requestId: String(direct.body.requestId),
      shareToken: token,
      proof: a2aPairingProof({
        secret,
        transcript: { role: "requester", ...asAskerSeesIt, requestId: String(direct.body.requestId) },
      }),
    });
    expect((await enter(String(direct.body.requestId), secret)).ok).toBe(true);
    expect(listA2aGrants({ direction: A2A_INCOMING_GRANT_DIRECTION })).toHaveLength(1);
  });

  it("is refused once the link it was asked under has been rotated", async () => {
    // Rotating the link is how an owner stops honouring one that was forwarded
    // somewhere it should not have been. A request already made under the old
    // one must stop with it, however right the code.
    const researcher = await publish("researcher", "Rae");
    const asker = createA2aTestKeys();
    const asked = await ask(asker, researcher.shareToken ?? "");
    expect(asked.proved.body).toMatchObject({ state: "waiting" });

    await upsertA2aPublishedAgent({
      hostPeerId: researcher.hostPeerId,
      hostAgentId: "researcher",
      shareToken: mintA2aShareToken(),
    });

    expect((await enter(asked.requestId, asked.secret)).ok).toBe(false);
    expect(listA2aGrants({ direction: A2A_INCOMING_GRANT_DIRECTION })).toHaveLength(0);
  });
});

describe("the owner's proof, on an approved status answer", () => {
  it("is there once a person has entered the code, and verifies as the ASKING side sees the pairing", async () => {
    const researcher = await publish("researcher", "Rae");
    const keys = createA2aTestKeys();
    const asked = await ask(keys, researcher.shareToken ?? "", { returnOrigin: "https://asking.example" });

    const before = await post("/__a2a__/pair/status", keys, {
      publicKey: keys.publicKey,
      requestId: asked.requestId,
      shareToken: researcher.shareToken,
    });
    expect(before.body).toMatchObject({ state: "pending" });
    expect(before.body.proof).toBeUndefined();

    // A wrong code changes nothing a peer can see.
    expect(await enter(asked.requestId, generateA2aPairingSecret())).toMatchObject({
      ok: false,
      reason: "invalid_code",
    });
    const still = await post("/__a2a__/pair/status", keys, {
      publicKey: keys.publicKey,
      requestId: asked.requestId,
      shareToken: researcher.shareToken,
    });
    expect(still.body).toEqual(before.body);

    expect((await enter(asked.requestId, asked.secret)).ok).toBe(true);
    const after = await post("/__a2a__/pair/status", keys, {
      publicKey: keys.publicKey,
      requestId: asked.requestId,
      shareToken: researcher.shareToken,
    });
    expect(after.body).toMatchObject({ state: "approved", hostAgentId: "researcher" });
    // Verified with nothing but what crossed the wire and the secret the asking
    // side minted: this is the check `outgoing.ts` makes before it imports.
    expect(
      a2aPairingProofMatches({
        secret: asked.secret,
        transcript: { role: "owner", ...asked.seen, ownerPublicKey: String(after.body.peerPublicKey) },
        proof: after.body.proof,
      }),
    ).toBe(true);
    // And it is not the asking side's own proof handed back.
    expect(after.body.proof).not.toBe(getA2aPairingRequest(asked.requestId)?.requesterProof);
  });

  it("goes to the peer it was made for, about the publication it was made for, and to nobody else", async () => {
    const researcher = await publish("researcher", "Rae");
    const secretary = await publish("secretary");
    const keys = createA2aTestKeys();
    const other = createA2aTestKeys();
    const asked = await ask(keys, researcher.shareToken ?? "");
    // The other peer is known here, and approved for the SAME agent, by a
    // pairing of its own.
    const theirs = await ask(other, researcher.shareToken ?? "");
    expect((await enter(asked.requestId, asked.secret)).ok).toBe(true);
    expect((await enter(theirs.requestId, theirs.secret)).ok).toBe(true);
    const ours = getA2aPairingRequest(asked.requestId)?.ownerProof;
    expect(ours).toBeTruthy();

    // Another peer quoting OUR request id reads its own approval, without our proof.
    const asOther = await post("/__a2a__/pair/status", other, {
      publicKey: other.publicKey,
      requestId: asked.requestId,
      shareToken: researcher.shareToken,
    });
    expect(asOther.body.state).toBe("approved");
    expect(asOther.body.proof).toBeUndefined();
    // And we, quoting our request id against another publication, get nothing.
    const wrongAgent = await post("/__a2a__/pair/status", keys, {
      publicKey: keys.publicKey,
      requestId: asked.requestId,
      shareToken: secretary.shareToken,
    });
    expect(wrongAgent.body.state).toBe("unknown");
    expect(wrongAgent.body.proof).toBeUndefined();
    expect(JSON.stringify([asOther.body, wrongAgent.body])).not.toContain(String(ours));
  });

  it("is not handed to a peer approved for TWO agents that quotes one request under the other's link", async () => {
    // The case above never decides on the publication binding: that caller
    // holds no grant on the second agent, so the grant check answers first.
    // Here ONE peer is approved for both, so the grant check passes and only
    // the binding of a request's row to the publication its token names stands
    // between the caller and a proof made for another agent. Found unpinned by
    // the independent review of wire 4.
    const researcher = await publish("researcher", "Rae");
    const secretary = await publish("secretary");
    const keys = createA2aTestKeys();
    const forResearcher = await ask(keys, researcher.shareToken ?? "");
    expect((await enter(forResearcher.requestId, forResearcher.secret)).ok).toBe(true);
    const forSecretary = await ask(keys, secretary.shareToken ?? "");
    expect((await enter(forSecretary.requestId, forSecretary.secret)).ok).toBe(true);
    const researcherProof = getA2aPairingRequest(forResearcher.requestId)?.ownerProof;
    expect(researcherProof).toBeTruthy();

    const crossed = await post("/__a2a__/pair/status", keys, {
      publicKey: keys.publicKey,
      requestId: forResearcher.requestId,
      shareToken: secretary.shareToken,
    });

    // Approved, truthfully, for the agent the TOKEN names, and no proof at all:
    // the request it quoted is not a request for that agent.
    expect(crossed.body).toMatchObject({ state: "approved", hostAgentId: "secretary" });
    expect(crossed.body.proof).toBeUndefined();
    expect(JSON.stringify(crossed.body)).not.toContain(String(researcherProof));

    // THE CONTROL: quoted under its own link, the same request carries it.
    const straight = await post("/__a2a__/pair/status", keys, {
      publicKey: keys.publicKey,
      requestId: forResearcher.requestId,
      shareToken: researcher.shareToken,
    });
    expect(straight.body.proof).toBe(researcherProof);
  });
});

/**
 * THE SAME SIGNED REQUEST TWICE, and what the second one gets (operator ruling
 * D4, 2026-09-26).
 *
 * `pair/request` and `pair/prove` spend the signature's nonce, durably, as every
 * other signed A2A request does; `pair/status` spends nothing, because it is
 * the call an honest asker makes every five seconds and a poll must write no
 * row. Found by the independent review of wire 4: with no nonce, a captured
 * prove sent again inside the signature window put an OLDER proof back on the
 * owner's row, and the friend's correct code was then refused.
 */
describe("a signed pairing request is single-use", () => {
  type Signed = { url: string; headers: Record<string, string>; raw: string };

  /** Sign once. `send` puts the same bytes on the wire as many times as asked. */
  async function sign(path: string, keys: Keys, body: Record<string, unknown>, nonce?: string): Promise<Signed> {
    const url = `${origin}${path}`;
    const raw = JSON.stringify({ v: A2A_PAIRING_WIRE_VERSION, ...body });
    const headers = await signA2aRequest({
      method: "POST",
      url,
      body: raw,
      keyId: keys.keyId,
      privateKeyPem: keys.privateKeyPem,
      ...(nonce ? { nonce } : {}),
    });
    return { url, headers, raw };
  }

  async function send(signed: Signed): Promise<{ status: number; body: RouteReply }> {
    const response = await fetch(signed.url, { method: "POST", headers: signed.headers, body: signed.raw });
    const text = await response.text();
    return { status: response.status, body: text ? (JSON.parse(text) as RouteReply) : {} };
  }

  function spentNonces(): Array<{ key_id: string; nonce: string; expires_at: number }> {
    return db().prepare("SELECT key_id, nonce, expires_at FROM a2a_seen_nonces").all() as Array<{
      key_id: string;
      nonce: string;
      expires_at: number;
    }>;
  }

  it("refuses a replayed `pair/request`, for a token it publishes and for one it does not, alike", async () => {
    const researcher = await publish("researcher", "Rae");
    for (const link of [researcher.shareToken ?? "", unknownShareToken()]) {
      const keys = createA2aTestKeys();
      const signed = await sign("/__a2a__/pair/request", keys, { publicKey: keys.publicKey, shareToken: link });
      const first = await send(signed);
      expect(first.status).toBe(200);
      expect(typeof first.body.requestId).toBe("string");
      // The same bytes again: one answer whether or not the token names
      // anything, so the refusal is no oracle for which agents are published.
      expect(await send(signed)).toEqual({ status: 401, body: { error: "replayed_nonce" } });
    }
  });

  it("refuses a replayed `pair/prove`, so an older proof cannot be put back over the latest", async () => {
    const researcher = await publish("researcher", "Rae");
    const link = researcher.shareToken ?? "";
    const keys = createA2aTestKeys();
    const asked = await ask(keys, link);
    const older = getA2aPairingRequest(asked.requestId)?.requesterProof;
    expect(older).toBeTruthy();

    // The asking side proves again under a fresh secret (a retried start), and
    // the owner keeps that LATEST proof.
    const code = generateA2aPairingSecret();
    const latest = a2aPairingProof({ secret: code, transcript: { role: "requester", ...asked.seen } });
    const again = await sign("/__a2a__/pair/prove", keys, {
      publicKey: keys.publicKey,
      requestId: asked.requestId,
      shareToken: link,
      proof: latest,
    });
    expect((await send(again)).body).toMatchObject({ state: "waiting" });
    expect(getA2aPairingRequest(asked.requestId)?.requesterProof).toBe(latest);

    // A copy of that same prove, sent again, is refused and moves nothing.
    expect(await send(again)).toEqual({ status: 401, body: { error: "replayed_nonce" } });
    expect(getA2aPairingRequest(asked.requestId)?.requesterProof).toBe(latest);
    // And the friend's code for the latest proof still works.
    expect((await enter(asked.requestId, code)).ok).toBe(true);
  });

  it("spends one bounded row per request and prove, and none for any number of status polls", async () => {
    const researcher = await publish("researcher", "Rae");
    const link = researcher.shareToken ?? "";
    const keys = createA2aTestKeys();
    const before = Date.now();
    const asked = await ask(keys, link);
    expect(asked.proved.body).toMatchObject({ state: "waiting" });
    const rows = spentNonces();
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.key_id).toBe(keys.keyId);
      // Expires: the whole acceptance window and both tolerances, and no longer.
      expect(row.expires_at).toBeGreaterThanOrEqual(before + A2A_NONCE_RETENTION_MS);
      expect(row.expires_at).toBeLessThanOrEqual(Date.now() + A2A_NONCE_RETENTION_MS);
    }

    // The honest poll, a fresh signature each beat, and the SAME signed poll
    // twice: every one answered, and not one row written.
    const poll = await sign("/__a2a__/pair/status", keys, {
      publicKey: keys.publicKey,
      requestId: asked.requestId,
      shareToken: link,
    });
    for (let beat = 0; beat < 3; beat += 1) {
      expect((await send(poll)).body).toMatchObject({ state: "pending" });
      expect(
        (
          await post("/__a2a__/pair/status", keys, {
            publicKey: keys.publicKey,
            requestId: asked.requestId,
            shareToken: link,
          })
        ).body,
      ).toMatchObject({ state: "pending" });
    }
    expect(spentNonces()).toEqual(rows);
  });

  it("sweeps a spent nonce once it has expired, on the next spend", async () => {
    // What bounds the table on a route anybody can sign for: every spend
    // deletes what has outlived the window.
    db()
      .prepare("INSERT INTO a2a_seen_nonces (key_id, nonce, expires_at) VALUES (?, ?, ?)")
      .run("old-key", "old-nonce", Date.now() - 1);
    const link = (await publish("researcher", "Rae")).shareToken ?? "";
    const keys = createA2aTestKeys();
    expect((await post("/__a2a__/pair/request", keys, { publicKey: keys.publicKey, shareToken: link })).status).toBe(
      200,
    );
    expect(spentNonces().map((row) => row.key_id)).toEqual([keys.keyId]);
  });

  it("refuses a nonce longer than any Player One signer sends, and writes nothing for it", async () => {
    const link = (await publish("researcher", "Rae")).shareToken ?? "";
    const keys = createA2aTestKeys();
    const signed = await sign(
      "/__a2a__/pair/request",
      keys,
      { publicKey: keys.publicKey, shareToken: link },
      "n".repeat(A2A_PAIRING_MAX_NONCE_CHARS + 1),
    );
    expect(await send(signed)).toEqual({ status: 401, body: { error: "replayed_nonce" } });
    expect(spentNonces()).toEqual([]);
    expect(listA2aPairingRequests()).toEqual([]);
  });
});
