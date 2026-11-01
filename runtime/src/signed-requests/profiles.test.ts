import { describe, expect, it } from "vitest";
import {
  A2A_NONCE_BYTES,
  A2A_NONCE_RETENTION_MS,
  A2A_SIGNATURE_CLOCK_TOLERANCE_SECONDS,
  A2A_SIGNATURE_NAME,
  A2A_SIGNATURE_PARAMS,
  A2A_SIGNATURE_PROFILE,
  A2A_SIGNATURE_TAG,
  A2A_SIGNATURE_TTL_SECONDS,
  A2A_SIGNED_FIELDS,
  signA2aRequest,
  verifyA2aRequestSignature,
} from "../a2a/request-auth.js";
import {
  contentDigestHeaderValue,
  nonceRetentionMs,
  signRequestWithProfile,
  verifyRequestWithProfile,
} from "../infra/http-message-signatures.js";
import { MEME_OWNER_SIGNATURE_PROFILE, SIGNED_REQUEST_PROFILES, signedRequestProfile } from "./profiles.js";
import { identityFromSeed } from "./signed-requests.test-helpers.js";

/**
 * The Meme profile is a wire contract with Meme's verifier, so every part of
 * it is pinned here by value: the label, the tag, the covered components in
 * order, the parameters, the window and the nonce size. It is Player One's A2A
 * profile with a different label and tag, and the A2A profile's own values are
 * pinned beside it because the two now share one signing engine
 * (`infra/http-message-signatures.ts`): a change to the engine that moved
 * either wire fails here.
 */

const KEY = identityFromSeed("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60");
const CREATED = 1_767_225_600;
const NONCE = "AAECAwQFBgcICQoLDA0ODw";
const COMPONENTS = '("@method" "@scheme" "@authority" "@path" "@query" "content-type" "content-digest")';

async function signMeme(method: string, url: string, body: string) {
  return await signRequestWithProfile(MEME_OWNER_SIGNATURE_PROFILE, {
    method,
    url,
    body,
    keyId: KEY.keyId,
    privateKeyPem: KEY.privateKeyPem,
    nonce: NONCE,
    now: () => CREATED * 1000,
  });
}

describe("the Meme signature profile", () => {
  it("holds exactly the agreed values", () => {
    expect(MEME_OWNER_SIGNATURE_PROFILE).toEqual({
      label: "meme",
      tag: "meme-owner-v1",
      alg: "ed25519",
      fields: ["@method", "@scheme", "@authority", "@path", "@query", "content-type", "content-digest"],
      params: ["created", "expires", "keyid", "alg", "nonce", "tag"],
      ttlSeconds: 600,
      clockToleranceSeconds: 300,
      nonceBytes: 16,
    });
  });

  it.each([
    ["GET", "https://us.meme.1p.dev/owner/mcp", ""],
    ["GET", "https://us.meme.1p.dev/v1/agents/ask-meme?view=full", ""],
    ["POST", "https://us.meme.1p.dev/owner/mcp", '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'],
    ["POST", "https://us.meme.1p.dev/v1/agents/ask-meme/versions?dryRun=1", '{"bytes":1024}'],
  ])("signs %s %s with the components, parameters, label and tag in order", async (method, url, body) => {
    const headers = await signMeme(method, url, body);
    expect(headers["signature-input"]).toBe(
      `meme=${COMPONENTS};created=${CREATED};expires=${CREATED + 600};keyid="${KEY.keyId}";alg="ed25519";nonce="${NONCE}";tag="meme-owner-v1"`,
    );
    expect(headers.signature).toMatch(/^meme=:[A-Za-z0-9+/]{86}==:$/);
    // Content-Type on every request, GETs included, and the digest of the exact body.
    expect(headers["content-type"]).toBe("application/json");
    expect(headers["content-digest"]).toBe(contentDigestHeaderValue(body));
  });

  it("uses this instance's key id: lowercase hex SHA-256 of the raw public key", async () => {
    const raw = Buffer.from(KEY.publicKey, "base64url");
    expect(raw).toHaveLength(32);
    const { createHash } = await import("node:crypto");
    expect(KEY.keyId).toBe(createHash("sha256").update(raw).digest("hex"));
  });

  it("draws a fresh 16-byte nonce for every request", async () => {
    const sign = () =>
      signRequestWithProfile(MEME_OWNER_SIGNATURE_PROFILE, {
        method: "GET",
        url: "https://us.meme.1p.dev/owner/mcp",
        body: "",
        keyId: KEY.keyId,
        privateKeyPem: KEY.privateKeyPem,
      });
    const nonces = await Promise.all([sign(), sign(), sign()]).then((all) =>
      all.map((headers) => /nonce="([^"]+)"/.exec(headers["signature-input"])?.[1] ?? ""),
    );
    expect(new Set(nonces).size).toBe(3);
    for (const nonce of nonces) {
      expect(Buffer.from(nonce, "base64url")).toHaveLength(16);
    }
  });

  it("is the only profile a destination may name, and the A2A profile is not one", () => {
    expect(Object.keys(SIGNED_REQUEST_PROFILES)).toEqual(["meme-owner-v1"]);
    expect(Object.values(SIGNED_REQUEST_PROFILES)).not.toContain(A2A_SIGNATURE_PROFILE);
    expect(signedRequestProfile(A2A_SIGNATURE_TAG)).toBeNull();
    expect(signedRequestProfile("a2a")).toBeNull();
    expect(signedRequestProfile("__proto__")).toBeNull();
  });
});

describe("a signature never crosses between the A2A and Meme protocols", () => {
  const lookup = () => KEY.publicKey;
  const url = "https://us.meme.1p.dev/owner/mcp";
  const body = '{"jsonrpc":"2.0","id":1,"method":"tools/list"}';

  it("an A2A verifier refuses a Meme signature", async () => {
    const headers = await signRequestWithProfile(MEME_OWNER_SIGNATURE_PROFILE, {
      method: "POST",
      url,
      body,
      keyId: KEY.keyId,
      privateKeyPem: KEY.privateKeyPem,
    });
    const verdict = await verifyA2aRequestSignature({
      method: "POST",
      url,
      headers,
      body,
      lookupPeerPublicKey: lookup,
    });
    expect(verdict).toMatchObject({ ok: false, reason: "wrong_tag" });
  });

  it("a Meme verifier refuses an A2A signature", async () => {
    const headers = await signA2aRequest({
      method: "POST",
      url,
      body,
      keyId: KEY.keyId,
      privateKeyPem: KEY.privateKeyPem,
    });
    const verdict = await verifyRequestWithProfile(MEME_OWNER_SIGNATURE_PROFILE, {
      method: "POST",
      url,
      headers,
      body,
      lookupPeerPublicKey: lookup,
    });
    expect(verdict).toMatchObject({ ok: false, reason: "wrong_tag" });
  });

  it("a Meme verifier accepts a Meme signature", async () => {
    const headers = await signRequestWithProfile(MEME_OWNER_SIGNATURE_PROFILE, {
      method: "POST",
      url,
      body,
      keyId: KEY.keyId,
      privateKeyPem: KEY.privateKeyPem,
    });
    const verdict = await verifyRequestWithProfile(MEME_OWNER_SIGNATURE_PROFILE, {
      method: "POST",
      url,
      headers,
      body,
      lookupPeerPublicKey: lookup,
    });
    expect(verdict).toMatchObject({ ok: true, keyId: KEY.keyId });
  });
});

describe("the A2A wire is unchanged by the shared engine", () => {
  it("keeps every A2A wire constant, byte for byte", () => {
    expect(A2A_SIGNATURE_NAME).toBe("a2a");
    expect(A2A_SIGNATURE_TAG).toBe("easy-a2a-v1");
    expect([...A2A_SIGNED_FIELDS]).toEqual([
      "@method",
      "@scheme",
      "@authority",
      "@path",
      "@query",
      "content-type",
      "content-digest",
    ]);
    expect([...A2A_SIGNATURE_PARAMS]).toEqual(["created", "expires", "keyid", "alg", "nonce", "tag"]);
    expect(A2A_SIGNATURE_TTL_SECONDS).toBe(600);
    expect(A2A_SIGNATURE_CLOCK_TOLERANCE_SECONDS).toBe(300);
    expect(A2A_NONCE_BYTES).toBe(16);
    expect(A2A_NONCE_RETENTION_MS).toBe(1_200_000);
  });

  it("assembles the A2A profile from exactly those constants", () => {
    expect(A2A_SIGNATURE_PROFILE).toEqual({
      label: A2A_SIGNATURE_NAME,
      tag: A2A_SIGNATURE_TAG,
      alg: "ed25519",
      fields: A2A_SIGNED_FIELDS,
      params: A2A_SIGNATURE_PARAMS,
      ttlSeconds: A2A_SIGNATURE_TTL_SECONDS,
      clockToleranceSeconds: A2A_SIGNATURE_CLOCK_TOLERANCE_SECONDS,
      nonceBytes: A2A_NONCE_BYTES,
    });
    expect(nonceRetentionMs(A2A_SIGNATURE_PROFILE)).toBe(A2A_NONCE_RETENTION_MS);
  });

  it("signs an A2A request with the a2a label and the A2A tag", async () => {
    const headers = await signA2aRequest({
      method: "POST",
      url: "https://host.example/a2a/researcher",
      body: "{}",
      keyId: KEY.keyId,
      privateKeyPem: KEY.privateKeyPem,
      nonce: NONCE,
      now: () => CREATED * 1000,
    });
    expect(headers["signature-input"]).toBe(
      `a2a=${COMPONENTS};created=${CREATED};expires=${CREATED + 600};keyid="${KEY.keyId}";alg="ed25519";nonce="${NONCE}";tag="easy-a2a-v1"`,
    );
  });
});
