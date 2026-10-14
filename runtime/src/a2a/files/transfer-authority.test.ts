import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { A2A_INCOMING_GRANT_DIRECTION, A2A_OUTGOING_GRANT_DIRECTION } from "../../canon/a2a-grant-state.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { TransferFetchRefusal, type TransferFetchInit } from "../../instance-transfer/index.js";
import { type A2aTestEnvironment, createA2aTestEnvironment, createA2aTestKeys } from "../a2a.test-helpers.js";
import { A2A_LOCAL_ONLY_RETURN_ROUTE } from "../conversation/return-route.js";
import { loadA2aInstanceIdentity } from "../identity.js";
import { A2A_OPEN_GRANTEE_PEER_ID } from "../open/types.js";
import { signA2aRequest, verifyA2aRequestSignature } from "../request-auth.js";
import { ensureSelfA2aPeer } from "../service.js";
import { markA2aContextDeleted, openA2aContext } from "../store/contexts.js";
import { createA2aGrant, revokeA2aGrant } from "../store/grants.js";
import { upsertA2aPeer } from "../store/peers.js";
import { upsertA2aPublishedAgent } from "../store/publications.js";
import { A2A_TWO_INSTANCE_TEST_ENV } from "../two-instance-test-mode.js";
import {
  A2A_TRANSFER_PURPOSE_KIND,
  a2aTransferMayServe,
  a2aTransferPurpose,
  createA2aTransferSignedFetch,
  resolveA2aTransferConversation,
  verifyA2aTransferRequest,
} from "./transfer-authority.js";

/**
 * The authority ports of the instance transfer adapter, against the real store,
 * the real signature profile and real sockets. Nothing here is a double: the
 * "other instance" is a loopback listener that verifies this instance's
 * signature with the production verifier, and a request refused "before it
 * leaves" is asserted as an ABSENCE at that listener, never as a status alone.
 */

const PEER = createA2aTestKeys();
const OTHER_PEER = createA2aTestKeys();
const SET_ID = "c".repeat(64);

type Seen = { method: string; url: string; headers: IncomingMessage["headers"]; body: Buffer };

let env: A2aTestEnvironment;
let server: Server;
let origin: string;
let seen: Seen[];
let answer: (req: IncomingMessage, body: Buffer) => Promise<{ status: number; body: string }>;
const previousPublicUrl = process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL;
const previousTestMode = process.env[A2A_TWO_INSTANCE_TEST_ENV];
const previousHarness = process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER;

beforeEach(async () => {
  env = createA2aTestEnvironment("a2a-transfer-authority-");
  seen = [];
  answer = async () => ({ status: 200, body: "{}" });
  server = createServer((req, res) => {
    const pieces: Buffer[] = [];
    req.on("data", (piece: Buffer) => pieces.push(piece));
    req.on("end", () => {
      const body = Buffer.concat(pieces);
      seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
      void answer(req, body).then((reply) => {
        res.writeHead(reply.status, { "content-type": "application/json" });
        res.end(reply.body);
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL = origin;
  delete process.env[A2A_TWO_INSTANCE_TEST_ENV];
  delete process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  restore("PLAYER_ONE_GATEWAY_PUBLIC_URL", previousPublicUrl);
  restore(A2A_TWO_INSTANCE_TEST_ENV, previousTestMode);
  restore("PLAYER_ONE_TEST_HARNESS_PROVIDER", previousHarness);
  env.dispose();
});

function restore(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

async function selfPeer() {
  const self = await ensureSelfA2aPeer();
  if (!self.ok) {
    throw new Error(`self peer unavailable: ${self.reason}`);
  }
  return self.peer;
}

/** A conversation this instance HOSTS: a paired peer uses an agent we published. */
async function hostedConversation(options?: { granteePeerId?: string; returnOrigin?: string }) {
  const self = await selfPeer();
  const peer = await upsertA2aPeer({ publicKey: PEER.publicKey, label: "importer" });
  const publication = await upsertA2aPublishedAgent({ hostPeerId: self.peerId, hostAgentId: "researcher" });
  const grant = await createA2aGrant({
    direction: A2A_INCOMING_GRANT_DIRECTION,
    granteePeerId: options?.granteePeerId ?? peer.peerId,
    publicationId: publication.publicationId,
    state: "active",
    ...(options?.returnOrigin ? { returnOrigin: options.returnOrigin } : {}),
  });
  const context = await openA2aContext({
    grantId: grant.grantId,
    role: "server",
    peerContextId: "their-context",
    localSessionKey: "agent:researcher:a2a:hosted",
    localAgentId: "researcher",
    returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
  });
  return { self, peer, grant, context, purpose: a2aTransferPurpose(context.contextKey) };
}

/** A conversation with an agent this instance IMPORTED: the grantee is this instance itself. */
async function importedConversation(cardUrl: string = origin) {
  const self = await selfPeer();
  const host = await upsertA2aPeer({ publicKey: PEER.publicKey, label: "host" });
  const publication = await upsertA2aPublishedAgent({ hostPeerId: host.peerId, hostAgentId: "researcher", cardUrl });
  const grant = await createA2aGrant({
    direction: A2A_OUTGOING_GRANT_DIRECTION,
    granteePeerId: self.peerId,
    publicationId: publication.publicationId,
    state: "active",
  });
  const context = await openA2aContext({
    grantId: grant.grantId,
    role: "client",
    peerContextId: "our-context",
    localSessionKey: "agent:acme-researcher:main",
    localAgentId: "acme-researcher",
    returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
  });
  return { self, host, grant, context, purpose: a2aTransferPurpose(context.contextKey) };
}

describe("whose set it is", () => {
  it("serves the grantee of a hosted conversation, and no other paired peer", async () => {
    const { peer, purpose } = await hostedConversation();
    const other = await upsertA2aPeer({ publicKey: OTHER_PEER.publicKey, label: "other" });
    expect(await a2aTransferMayServe({ peerId: peer.peerId, purpose })).toBe(true);
    expect(await a2aTransferMayServe({ peerId: other.peerId, purpose })).toBe(false);
  });

  it("serves the HOST of an imported conversation, never the grantee, which is this instance", async () => {
    const { self, host, purpose } = await importedConversation();
    expect(await a2aTransferMayServe({ peerId: host.peerId, purpose })).toBe(true);
    expect(await a2aTransferMayServe({ peerId: self.peerId, purpose })).toBe(false);
  });

  it("stops serving the moment the grant is revoked", async () => {
    const { peer, grant, purpose } = await hostedConversation();
    expect(await a2aTransferMayServe({ peerId: peer.peerId, purpose })).toBe(true);
    await revokeA2aGrant(grant.grantId);
    expect(await a2aTransferMayServe({ peerId: peer.peerId, purpose })).toBe(false);
  });

  it("stops serving a conversation that was deleted while its grant lives on", async () => {
    const { peer, context, purpose } = await hostedConversation();
    await markA2aContextDeleted(context.contextKey);
    expect(await a2aTransferMayServe({ peerId: peer.peerId, purpose })).toBe(false);
  });

  it("refuses a grant nobody has approved yet", async () => {
    const self = await selfPeer();
    const peer = await upsertA2aPeer({ publicKey: PEER.publicKey });
    const publication = await upsertA2aPublishedAgent({ hostPeerId: self.peerId, hostAgentId: "researcher" });
    const grant = await createA2aGrant({
      direction: A2A_INCOMING_GRANT_DIRECTION,
      granteePeerId: peer.peerId,
      publicationId: publication.publicationId,
      state: "pending",
    });
    const context = await openA2aContext({
      grantId: grant.grantId,
      role: "server",
      peerContextId: "early",
      localSessionKey: "agent:researcher:a2a:early",
      localAgentId: "researcher",
      returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
    });
    expect(await a2aTransferMayServe({ peerId: peer.peerId, purpose: a2aTransferPurpose(context.contextKey) })).toBe(
      false,
    );
  });

  it("refuses a public link's conversation, even to a peer row forged with the reserved id", async () => {
    const { purpose } = await hostedConversation({ granteePeerId: A2A_OPEN_GRANTEE_PEER_ID });
    // The store mints UUIDs, so this row cannot arise in production
    // (`open/two-classes.test.ts` plants the same one). With it, the signer's id
    // EQUALS the grantee's, and only the refusal of `@open` in its own right
    // stands between a stranger's conversation and a file.
    getPlayerOneDb()
      .prepare(
        `INSERT INTO a2a_peers (peer_id, key_id, public_key, label, is_self, created_at, updated_at)
         VALUES (?, ?, ?, 'forged', 0, 1, 1)`,
      )
      .run(A2A_OPEN_GRANTEE_PEER_ID, OTHER_PEER.keyId, OTHER_PEER.publicKey);
    expect(await a2aTransferMayServe({ peerId: A2A_OPEN_GRANTEE_PEER_ID, purpose })).toBe(false);
    expect(resolveA2aTransferConversation(purpose)).toBeNull();
  });

  it("refuses another consumer's purpose and a conversation that does not exist", async () => {
    const { peer, context } = await hostedConversation();
    expect(
      await a2aTransferMayServe({ peerId: peer.peerId, purpose: { kind: "backup", ref: context.contextKey } }),
    ).toBe(false);
    expect(
      await a2aTransferMayServe({ peerId: peer.peerId, purpose: { kind: A2A_TRANSFER_PURPOSE_KIND, ref: "no:such" } }),
    ).toBe(false);
  });

  it("answers no when the question itself throws", async () => {
    const { peer } = await hostedConversation();
    const exploding = {
      kind: A2A_TRANSFER_PURPOSE_KIND,
      get ref(): string {
        throw new Error("the store is gone");
      },
    };
    expect(await a2aTransferMayServe({ peerId: peer.peerId, purpose: exploding })).toBe(false);
  });
});

describe("who signed a request for a set", () => {
  /** The adapter's `verifyRequest`, behind a real listener, asked by a real signed request. */
  async function ask(signer: { keyId: string; privateKeyPem: string } | null, options?: { post?: string }) {
    const verdicts: Array<{ ok: boolean; peerId?: string }> = [];
    answer = async (req, body) => {
      verdicts.push(await verifyA2aTransferRequest(req, req.method === "POST" ? body : null));
      return { status: 200, body: "{}" };
    };
    const url = `${origin}/__files__/xfer_${SET_ID}/${options?.post === undefined ? "manifest" : "receipt"}`;
    const method = options?.post === undefined ? "GET" : "POST";
    const headers = signer
      ? await signA2aRequest({
          method,
          url,
          body: options?.post ?? "",
          keyId: signer.keyId,
          privateKeyPem: signer.privateKeyPem,
        })
      : {};
    await fetch(url, { method, headers, ...(options?.post === undefined ? {} : { body: options.post }) });
    return verdicts[0];
  }

  it("admits a paired peer that uses no publication of ours, for a GET and for a receipt's body", async () => {
    await selfPeer();
    const peer = await upsertA2aPeer({ publicKey: PEER.publicKey });
    expect(await ask(PEER)).toEqual({ ok: true, peerId: peer.peerId });
    expect(await ask(PEER, { post: JSON.stringify({ v: 1 }) })).toEqual({ ok: true, peerId: peer.peerId });
  });

  it("refuses an unsigned request, an unknown key and this instance's own key", async () => {
    await selfPeer();
    await upsertA2aPeer({ publicKey: PEER.publicKey });
    expect(await ask(null)).toEqual({ ok: false });
    expect(await ask(OTHER_PEER)).toEqual({ ok: false });
    const identity = loadA2aInstanceIdentity();
    if (!identity.ok) {
      throw new Error("identity unavailable");
    }
    expect(await ask({ keyId: identity.identity.keyId, privateKeyPem: identity.identity.privateKeyPem })).toEqual({
      ok: false,
    });
  });

  it("refuses everybody while this instance has no public address to be checked against", async () => {
    await selfPeer();
    await upsertA2aPeer({ publicKey: PEER.publicKey });
    const url = `${origin}/__files__/xfer_${SET_ID}/manifest`;
    const headers = await signA2aRequest({
      method: "GET",
      url,
      body: "",
      keyId: PEER.keyId,
      privateKeyPem: PEER.privateKeyPem,
    });
    const verdicts: Array<{ ok: boolean }> = [];
    answer = async (req) => {
      delete process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL;
      verdicts.push(await verifyA2aTransferRequest(req, null));
      return { status: 200, body: "{}" };
    };
    await fetch(url, { headers });
    expect(verdicts).toEqual([{ ok: false }]);
  });
});

describe("where a request for a set may go", () => {
  const init = (overrides?: Partial<TransferFetchInit>): TransferFetchInit => ({
    method: "GET",
    signal: new AbortController().signal,
    redirect: "error",
    ...overrides,
  });
  /** What a LOCAL refusal is: the component's own typed throw, never a made-up response. */
  const refusal = async (asked: Promise<Response>): Promise<{ refused: string } | { status: number }> => {
    try {
      return { status: (await asked).status };
    } catch (error) {
      if (error instanceof TransferFetchRefusal) {
        return { refused: error.reason };
      }
      throw error;
    }
  };

  it("signs as this instance, to the imported agent's own address, with the range it was asked for", async () => {
    const { self, host, purpose } = await importedConversation();
    const identity = loadA2aInstanceIdentity();
    if (!identity.ok) {
      throw new Error("identity unavailable");
    }
    const signedFetch = createA2aTransferSignedFetch({ purposeOf: (setId) => (setId === SET_ID ? purpose : null) });
    const url = `${origin}/__files__/xfer_${SET_ID}/f/0`;
    const response = await signedFetch(
      host.peerId,
      url,
      init({ headers: { "accept-encoding": "identity", range: "bytes=5-9", "if-range": '"abc"' } }),
    );
    expect(response.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0].headers.range).toBe("bytes=5-9");
    expect(seen[0].headers["if-range"]).toBe('"abc"');
    const verified = await verifyA2aRequestSignature({
      method: "GET",
      url,
      headers: seen[0].headers,
      body: "",
      lookupPeerPublicKey: (keyId) => (keyId === identity.identity.keyId ? identity.identity.publicKey : null),
    });
    expect(verified).toMatchObject({ ok: true, keyId: identity.identity.keyId });
    expect(self.peerId).not.toBe(host.peerId);
  });

  it("signs a receipt's body, byte for byte", async () => {
    const { host, purpose } = await importedConversation();
    const identity = loadA2aInstanceIdentity();
    if (!identity.ok) {
      throw new Error("identity unavailable");
    }
    const signedFetch = createA2aTransferSignedFetch({ purposeOf: () => purpose });
    const url = `${origin}/__files__/xfer_${SET_ID}/receipt`;
    const body = Buffer.from(JSON.stringify({ v: 1, setId: SET_ID }));
    await signedFetch(
      host.peerId,
      url,
      init({ method: "POST", headers: { "content-type": "application/json" }, body }),
    );
    expect(seen[0].body.equals(body)).toBe(true);
    expect(
      await verifyA2aRequestSignature({
        method: "POST",
        url,
        headers: seen[0].headers,
        body: seen[0].body,
        lookupPeerPublicKey: () => identity.identity.publicKey,
      }),
    ).toMatchObject({ ok: true });
  });

  it("refuses an address off the peer's recorded origin before any request leaves", async () => {
    // The card address is somewhere else entirely; the offer names THIS listener.
    const { host, purpose } = await importedConversation("https://host.example");
    const signedFetch = createA2aTransferSignedFetch({ purposeOf: () => purpose });
    const asked = signedFetch(host.peerId, `${origin}/__files__/xfer_${SET_ID}/manifest`, init());
    expect(await refusal(asked)).toEqual({ refused: "invalid_offer" });
    expect(seen).toHaveLength(0);
  });

  it("refuses a peer that is not the set's counterparty, a revoked grant and an unknown set", async () => {
    const { host, grant, purpose } = await importedConversation();
    const other = await upsertA2aPeer({ publicKey: OTHER_PEER.publicKey });
    const url = `${origin}/__files__/xfer_${SET_ID}/manifest`;
    const signedFetch = createA2aTransferSignedFetch({ purposeOf: (setId) => (setId === SET_ID ? purpose : null) });
    expect(await refusal(signedFetch(other.peerId, url, init()))).toEqual({ refused: "unauthorized" });
    expect(
      await refusal(signedFetch(host.peerId, `${origin}/__files__/xfer_${"d".repeat(64)}/manifest`, init())),
    ).toEqual({
      refused: "revoked",
    });
    await revokeA2aGrant(grant.grantId);
    expect(await refusal(signedFetch(host.peerId, url, init()))).toEqual({ refused: "revoked" });
    expect(seen).toHaveLength(0);
  });

  it("never opens a private address a PEER supplied, outside the two-instance test switch", async () => {
    // A hosted grant's return origin came out of the other instance's pairing
    // body. No person here typed it, so a loopback literal in it stays closed.
    const { peer, purpose } = await hostedConversation({ returnOrigin: origin });
    const signedFetch = createA2aTransferSignedFetch({ purposeOf: () => purpose });
    const url = `${origin}/__files__/xfer_${SET_ID}/manifest`;
    expect(await refusal(signedFetch(peer.peerId, url, init()))).toEqual({ refused: "unauthorized" });
    expect(seen).toHaveLength(0);

    // The positive control, and the one condition two instances on one machine
    // need: the same call reaches the listener under the round's test switch,
    // which takes BOTH variables; either one alone opens nothing.
    process.env[A2A_TWO_INSTANCE_TEST_ENV] = "1000";
    expect(await refusal(signedFetch(peer.peerId, url, init()))).toEqual({ refused: "unauthorized" });
    expect(seen).toHaveLength(0);
    process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER = "1";
    expect(await refusal(signedFetch(peer.peerId, url, init()))).toEqual({ status: 200 });
    expect(seen).toHaveLength(1);
  });

  it("has nowhere to go for a hosted grant that recorded no return address", async () => {
    const { peer, purpose } = await hostedConversation();
    const signedFetch = createA2aTransferSignedFetch({ purposeOf: () => purpose });
    const asked = signedFetch(peer.peerId, `${origin}/__files__/xfer_${SET_ID}/manifest`, init());
    expect(await refusal(asked)).toEqual({ refused: "unauthorized" });
    expect(seen).toHaveLength(0);
  });
});
