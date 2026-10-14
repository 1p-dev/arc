import crypto from "node:crypto";
import { createSigner, httpbis } from "http-message-signatures";
import { describe, expect, it } from "vitest";
import { publicKeyRawBase64UrlFromPem } from "../infra/device-identity.js";
import {
  A2A_NONCE_RETENTION_MS,
  A2A_SIGNATURE_CLOCK_TOLERANCE_SECONDS,
  A2A_SIGNATURE_NAME,
  A2A_SIGNATURE_PARAMS,
  A2A_SIGNATURE_TAG,
  A2A_SIGNATURE_TTL_SECONDS,
  A2A_SIGNED_FIELDS,
  contentDigestHeaderValue,
  contentDigestMatches,
  signA2aRequest,
  verifyA2aRequestSignature,
} from "./request-auth.js";

/**
 * The request-auth profile, exercised end to end against the real library.
 *
 * The case that BITES is `rejects a body swapped under a valid signature`: RFC
 * 9421 signs the Content-Digest HEADER, not the bytes, so a verifier that calls
 * verifyMessage and stops accepts a replaced body with a signature that checks
 * out. Remove the independent digest check in `verifyA2aRequestSignature` and
 * that case is the only one that goes red.
 *
 * The rest are regression pins, one per way the defect comes in: a replayed
 * request, a request signed by the wrong peer, a stale one, one whose path was
 * rewritten in flight, one whose signature was minted for another protocol on
 * the same host, and an unsigned one.
 */

type Keys = { keyId: string; publicKey: string; privateKeyPem: string };

function makeKeys(keyId: string): Keys {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  return {
    keyId,
    publicKey: publicKeyRawBase64UrlFromPem(publicKey.export({ type: "spki", format: "pem" }).toString()),
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

const ALICE = makeKeys("alice-key");
const MALLORY = makeKeys("mallory-key");
const URL_UNDER_TEST = "https://host.example/a2a/researcher";
const BODY = JSON.stringify({ jsonrpc: "2.0", method: "message/send", params: { text: "hello" } });

function directory(...keys: Keys[]): (keyId: string) => string | null {
  return (keyId) => keys.find((key) => key.keyId === keyId)?.publicKey ?? null;
}

/** A single-use nonce recorder, the in-memory twin of the 1p.db table. */
function nonceRecorder(): { consume: (p: { keyId: string; nonce: string }) => boolean; size: () => number } {
  const seen = new Set<string>();
  return {
    consume: ({ keyId, nonce }) => {
      const key = `${keyId}:${nonce}`;
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    },
    size: () => seen.size,
  };
}

async function signed(overrides?: { keys?: Keys; url?: string; body?: string; nonce?: string; now?: () => number }) {
  const keys = overrides?.keys ?? ALICE;
  return await signA2aRequest({
    method: "POST",
    url: overrides?.url ?? URL_UNDER_TEST,
    body: overrides?.body ?? BODY,
    keyId: keys.keyId,
    privateKeyPem: keys.privateKeyPem,
    nonce: overrides?.nonce,
    now: overrides?.now,
  });
}

describe("A2A request signing", () => {
  it("accepts a request the paired peer signed (control: the harness can pass)", async () => {
    const headers = await signed();
    const result = await verifyA2aRequestSignature({
      method: "POST",
      url: URL_UNDER_TEST,
      headers,
      body: BODY,
      lookupPeerPublicKey: directory(ALICE),
    });
    expect(result).toMatchObject({ ok: true, keyId: "alice-key" });
  });

  it("binds the fields and parameters the profile names", async () => {
    const headers = await signed();
    const input = headers["signature-input"];
    for (const field of A2A_SIGNED_FIELDS) {
      expect(input).toContain(`"${field}"`);
    }
    for (const parameter of A2A_SIGNATURE_PARAMS) {
      expect(input).toContain(`${parameter}=`);
    }
    expect(input).toContain(`${A2A_SIGNATURE_NAME}=(`);
    expect(input).toContain(`tag="${A2A_SIGNATURE_TAG}"`);
    expect(headers["content-digest"]).toBe(contentDigestHeaderValue(BODY));
  });

  // THE ONE THAT BITES.
  it("rejects a body swapped under a valid signature", async () => {
    const headers = await signed();
    const swapped = JSON.stringify({ jsonrpc: "2.0", method: "message/send", params: { text: "transfer it all" } });
    const result = await verifyA2aRequestSignature({
      method: "POST",
      url: URL_UNDER_TEST,
      headers,
      body: swapped,
      lookupPeerPublicKey: directory(ALICE),
    });
    expect(result).toEqual({ ok: false, reason: "digest_mismatch" });
  });

  it("rejects a body swapped together with its digest header", async () => {
    const headers = await signed();
    const swapped = "{}";
    const result = await verifyA2aRequestSignature({
      method: "POST",
      url: URL_UNDER_TEST,
      headers: { ...headers, "content-digest": contentDigestHeaderValue(swapped) },
      body: swapped,
      lookupPeerPublicKey: directory(ALICE),
    });
    expect(result).toMatchObject({ ok: false, reason: "bad_signature" });
  });

  it("refuses the same request twice (regression pin: replay)", async () => {
    const headers = await signed();
    const nonces = nonceRecorder();
    const first = await verifyA2aRequestSignature({
      method: "POST",
      url: URL_UNDER_TEST,
      headers,
      body: BODY,
      lookupPeerPublicKey: directory(ALICE),
      consumeNonce: nonces.consume,
    });
    const second = await verifyA2aRequestSignature({
      method: "POST",
      url: URL_UNDER_TEST,
      headers,
      body: BODY,
      lookupPeerPublicKey: directory(ALICE),
      consumeNonce: nonces.consume,
    });
    expect(first.ok).toBe(true);
    expect(second).toMatchObject({ ok: false, reason: "replayed_nonce" });
    expect(nonces.size()).toBe(1);
  });

  it("refuses a key that is not a paired peer (regression pin: wrong peer)", async () => {
    const headers = await signed({ keys: MALLORY });
    const result = await verifyA2aRequestSignature({
      method: "POST",
      url: URL_UNDER_TEST,
      headers,
      body: BODY,
      lookupPeerPublicKey: directory(ALICE),
    });
    expect(result).toMatchObject({ ok: false, reason: "unknown_peer" });
  });

  it("refuses a signature made with a different key under a known key id", async () => {
    // Mallory signs but claims Alice's key id: the directory hands back Alice's
    // key and the maths fails. This is the case an id-only lookup would pass.
    const headers = await signed({ keys: { ...MALLORY, keyId: ALICE.keyId } });
    const result = await verifyA2aRequestSignature({
      method: "POST",
      url: URL_UNDER_TEST,
      headers,
      body: BODY,
      lookupPeerPublicKey: directory(ALICE),
    });
    expect(result).toMatchObject({ ok: false, reason: "bad_signature" });
  });

  it("refuses a signature older than the window (regression pin: stale)", async () => {
    const headers = await signed({ now: () => Date.now() - 30 * 60 * 1000 });
    const result = await verifyA2aRequestSignature({
      method: "POST",
      url: URL_UNDER_TEST,
      headers,
      body: BODY,
      lookupPeerPublicKey: directory(ALICE),
    });
    expect(result).toMatchObject({ ok: false, reason: "stale_signature" });
  });

  /**
   * The window the two constants actually produce, measured rather than
   * assumed. The library subtracts `tolerance` from `created` before the
   * `maxAge` comparison, so the past window is `maxAge - tolerance` and the
   * future window is `tolerance`. An earlier pair (60 and 5) gave a peer six
   * seconds fast a blanket failure, which is why these bounds are pinned.
   */
  const pastBound = A2A_SIGNATURE_TTL_SECONDS - A2A_SIGNATURE_CLOCK_TOLERANCE_SECONDS;
  const futureBound = A2A_SIGNATURE_CLOCK_TOLERANCE_SECONDS;

  it.each([
    ["a peer whose clock runs slow, inside the window", -(pastBound - 10), true],
    ["a peer whose clock runs slow, outside it", -(pastBound + 10), false],
    ["a peer whose clock runs fast, inside the window", futureBound - 10, true],
    ["a peer whose clock runs fast, outside it", futureBound + 10, false],
  ] as const)("accepts or refuses %s", async (_label, offsetSeconds, accepted) => {
    const headers = await signed({ now: () => Date.now() + offsetSeconds * 1000 });
    const result = await verifyA2aRequestSignature({
      method: "POST",
      url: URL_UNDER_TEST,
      headers,
      body: BODY,
      lookupPeerPublicKey: directory(ALICE),
    });
    if (accepted) {
      expect(result).toMatchObject({ ok: true });
      return;
    }
    expect(result).toMatchObject({ ok: false, reason: "stale_signature" });
    // The offset travels with the refusal: a clock is the likeliest cause and
    // the hardest thing to guess at from the other end.
    expect(result.ok === false && result.clockOffsetSeconds).toBeCloseTo(offsetSeconds, -1);
  });

  it("gives both ends of the window five minutes", () => {
    expect(pastBound).toBe(300);
    expect(futureBound).toBe(300);
    // The nonce outlives the whole window, or a replay lands after the record
    // is pruned and before the signature expires.
    expect(A2A_NONCE_RETENTION_MS / 1000).toBeGreaterThanOrEqual(pastBound + futureBound);
  });

  it("refuses a request whose query was rewritten in flight", async () => {
    // Without @query in the signed set this passes: same method, same path,
    // different object. Measured on this profile before @query was added.
    const url = `${URL_UNDER_TEST}?task=1&role=reader`;
    const headers = await signed({ url });
    expect(
      await verifyA2aRequestSignature({
        method: "POST",
        url,
        headers,
        body: BODY,
        lookupPeerPublicKey: directory(ALICE),
      }),
    ).toMatchObject({ ok: true });
    expect(
      await verifyA2aRequestSignature({
        method: "POST",
        url: `${URL_UNDER_TEST}?task=2&role=admin`,
        headers,
        body: BODY,
        lookupPeerPublicKey: directory(ALICE),
      }),
    ).toMatchObject({ ok: false, reason: "bad_signature" });
  });

  it("refuses the same request downgraded to plain http", async () => {
    const headers = await signed();
    const result = await verifyA2aRequestSignature({
      method: "POST",
      url: URL_UNDER_TEST.replace("https://", "http://"),
      headers,
      body: BODY,
      lookupPeerPublicKey: directory(ALICE),
    });
    expect(result).toMatchObject({ ok: false, reason: "bad_signature" });
  });

  it("refuses a request whose path was rewritten in flight", async () => {
    const headers = await signed();
    const result = await verifyA2aRequestSignature({
      method: "POST",
      url: "https://host.example/a2a/finance",
      headers,
      body: BODY,
      lookupPeerPublicKey: directory(ALICE),
    });
    expect(result).toMatchObject({ ok: false, reason: "bad_signature" });
  });

  it("refuses a request whose method was changed in flight", async () => {
    const headers = await signed();
    const result = await verifyA2aRequestSignature({
      method: "GET",
      url: URL_UNDER_TEST,
      headers,
      body: BODY,
      lookupPeerPublicKey: directory(ALICE),
    });
    expect(result).toMatchObject({ ok: false, reason: "bad_signature" });
  });

  it("refuses a signature minted for another protocol on the same host", async () => {
    // Everything checks out except the tag, which is what stops a signature
    // issued for some other Player One surface being lifted into the A2A ingress.
    const body = BODY;
    const signer = createSigner(crypto.createPrivateKey(ALICE.privateKeyPem), "ed25519", ALICE.keyId);
    const now = Date.now();
    const message = await httpbis.signMessage(
      {
        key: signer,
        name: A2A_SIGNATURE_NAME,
        fields: [...A2A_SIGNED_FIELDS],
        params: [...A2A_SIGNATURE_PARAMS],
        paramValues: {
          created: new Date(now),
          expires: new Date(now + 60_000),
          nonce: "some-other-nonce",
          tag: "player-one-something-else",
        },
      },
      {
        method: "POST",
        url: URL_UNDER_TEST,
        headers: { "content-type": "application/json", "content-digest": contentDigestHeaderValue(body) },
      },
    );
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(message.headers)) {
      headers[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : value;
    }
    const result = await verifyA2aRequestSignature({
      method: "POST",
      url: URL_UNDER_TEST,
      headers,
      body,
      lookupPeerPublicKey: directory(ALICE),
    });
    expect(result).toMatchObject({ ok: false, reason: "wrong_tag" });
  });

  it("refuses an unsigned request", async () => {
    const result = await verifyA2aRequestSignature({
      method: "POST",
      url: URL_UNDER_TEST,
      headers: { "content-type": "application/json", "content-digest": contentDigestHeaderValue(BODY) },
      body: BODY,
      lookupPeerPublicKey: directory(ALICE),
    });
    expect(result).toEqual({ ok: false, reason: "missing_signature" });
  });

  it("refuses a request with no digest header at all", async () => {
    const headers = await signed();
    const { "content-digest": _dropped, ...withoutDigest } = headers;
    const result = await verifyA2aRequestSignature({
      method: "POST",
      url: URL_UNDER_TEST,
      headers: withoutDigest,
      body: BODY,
      lookupPeerPublicKey: directory(ALICE),
    });
    expect(result).toEqual({ ok: false, reason: "digest_mismatch" });
  });
});

/**
 * The verifier's required set is load-bearing and, until this block, untested:
 * the reviewer's mutation run set `requiredFields` and `requiredParams` to `[]`
 * and the whole suite stayed green, while a signature carrying no `created` and
 * no `expires` verified. A peer chooses what it signs, so anything the profile
 * does not REQUIRE is a field the other side can simply leave out.
 */
describe("every covered component is required, not merely offered", () => {
  /** Sign with an arbitrary subset, the way a peer that omits things would. */
  async function signWith(fields: readonly string[], params: readonly string[]) {
    const signer = createSigner(crypto.createPrivateKey(ALICE.privateKeyPem), "ed25519", ALICE.keyId);
    const now = Date.now();
    const message = await httpbis.signMessage(
      {
        key: signer,
        name: A2A_SIGNATURE_NAME,
        fields: [...fields],
        params: [...params],
        paramValues: {
          created: new Date(now),
          expires: new Date(now + 60_000),
          nonce: `n-${fields.length}-${params.length}-${Math.random()}`,
          tag: A2A_SIGNATURE_TAG,
        },
      },
      {
        method: "POST",
        url: URL_UNDER_TEST,
        headers: { "content-type": "application/json", "content-digest": contentDigestHeaderValue(BODY) },
      },
    );
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(message.headers)) {
      headers[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : value;
    }
    return headers;
  }

  async function verify(headers: Record<string, string>) {
    return await verifyA2aRequestSignature({
      method: "POST",
      url: URL_UNDER_TEST,
      headers,
      body: BODY,
      lookupPeerPublicKey: directory(ALICE),
    });
  }

  it("accepts the full set (control: the matrix can pass)", async () => {
    expect(await verify(await signWith(A2A_SIGNED_FIELDS, A2A_SIGNATURE_PARAMS))).toMatchObject({ ok: true });
  });

  it.each([...A2A_SIGNED_FIELDS])("refuses a signature that leaves out %s", async (dropped) => {
    const fields = A2A_SIGNED_FIELDS.filter((field) => field !== dropped);
    expect(await verify(await signWith(fields, A2A_SIGNATURE_PARAMS))).toMatchObject({ ok: false });
  });

  it.each([...A2A_SIGNATURE_PARAMS])("refuses a signature that leaves out the %s parameter", async (dropped) => {
    const params = A2A_SIGNATURE_PARAMS.filter((param) => param !== dropped);
    expect(await verify(await signWith(A2A_SIGNED_FIELDS, params))).toMatchObject({ ok: false });
  });

  it("refuses a signature carrying no created and no expires at all", async () => {
    // The sharpest case the coverage hole allowed: with no freshness parameters
    // the window cannot be applied, so the signature never goes stale.
    const params = A2A_SIGNATURE_PARAMS.filter((param) => param !== "created" && param !== "expires");
    expect(await verify(await signWith(A2A_SIGNED_FIELDS, params))).toMatchObject({ ok: false });
  });
});

/**
 * Staleness is held TWICE, and each belt must hold on its own.
 *
 * The library refuses a signature whose `created` is older than `maxAge`, and
 * separately one whose signed `expires` has passed. Every other case here signs
 * both from the same clock, so either belt alone refuses them, and a mutation
 * that dropped `maxAge` from the verifier stayed green. The PEER chooses what it
 * signs: a far-future `expires` must not keep an old signature alive, and a
 * fresh `created` must not revive an expired one.
 */
describe("the freshness window has two belts, and each holds alone", () => {
  async function signAt(createdMs: number, expiresMs: number) {
    const signer = createSigner(crypto.createPrivateKey(ALICE.privateKeyPem), "ed25519", ALICE.keyId);
    const message = await httpbis.signMessage(
      {
        key: signer,
        name: A2A_SIGNATURE_NAME,
        fields: [...A2A_SIGNED_FIELDS],
        params: [...A2A_SIGNATURE_PARAMS],
        paramValues: {
          created: new Date(createdMs),
          expires: new Date(expiresMs),
          nonce: `belt-${createdMs}-${expiresMs}`,
          tag: A2A_SIGNATURE_TAG,
        },
      },
      {
        method: "POST",
        url: URL_UNDER_TEST,
        headers: { "content-type": "application/json", "content-digest": contentDigestHeaderValue(BODY) },
      },
    );
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(message.headers)) {
      headers[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : value;
    }
    return await verifyA2aRequestSignature({
      method: "POST",
      url: URL_UNDER_TEST,
      headers,
      body: BODY,
      lookupPeerPublicKey: directory(ALICE),
    });
  }
  const YEAR_MS = 365 * 24 * 60 * 60 * 1000;

  it("accepts a fresh signature with a far-future expires (control: the long expiry alone is not refused)", async () => {
    const now = Date.now();
    expect(await signAt(now, now + YEAR_MS)).toMatchObject({ ok: true });
  });

  it("refuses an old created even when the peer signed an expires a year away (the maxAge belt)", async () => {
    const now = Date.now();
    const result = await signAt(now - 30 * 60 * 1000, now + YEAR_MS);
    expect(result).toMatchObject({ ok: false, reason: "stale_signature" });
  });

  it("refuses an expires that has passed even when created is fresh (the expires belt)", async () => {
    const now = Date.now();
    const result = await signAt(now, now - (A2A_SIGNATURE_CLOCK_TOLERANCE_SECONDS + 60) * 1000);
    expect(result).toMatchObject({ ok: false, reason: "stale_signature" });
  });
});

describe("content digest", () => {
  it("matches its own body and nothing else", () => {
    expect(contentDigestMatches(contentDigestHeaderValue("abc"), "abc")).toBe(true);
    expect(contentDigestMatches(contentDigestHeaderValue("abc"), "abd")).toBe(false);
    expect(contentDigestMatches(undefined, "abc")).toBe(false);
  });

  it("ignores algorithms it cannot check and still requires sha-256", () => {
    const line = contentDigestHeaderValue("abc");
    expect(contentDigestMatches(`sha-512=:AAAA:, ${line}`, "abc")).toBe(true);
    expect(contentDigestMatches("sha-512=:AAAA:", "abc")).toBe(false);
  });

  it("treats bytes and their string form as the same body", () => {
    expect(contentDigestMatches(contentDigestHeaderValue("abc"), new TextEncoder().encode("abc"))).toBe(true);
  });
});
