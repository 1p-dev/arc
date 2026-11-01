import crypto from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ED25519_SPKI_PREFIX } from "../infra/device-identity.js";
import { signRequestWithProfile } from "../infra/http-message-signatures.js";
import { MEME_OWNER_SIGNATURE_PROFILE } from "./profiles.js";
import { identityFromSeed } from "./signed-requests.test-helpers.js";

/**
 * Interop with Meme's verifier, by test vector.
 *
 * Every `meme-owner-v1*.vectors.json` beside this file is read: Player One's
 * own (`meme-owner-v1.vectors.json`, which Meme's verifier also checks) and
 * any Meme publishes, dropped in with the same shape. Each vector is a key
 * pair from a fixed seed, a fixed request, a fixed `created` and nonce, and the
 * expected `Content-Digest`, `Signature-Input` and `Signature`. Ed25519 is
 * deterministic, so the signer must reproduce them byte for byte.
 *
 * Each vector is also checked WITHOUT the signing library: the RFC 9421
 * signature base is written out by hand from the request and the expected
 * `Signature-Input`, and the expected signature is verified over it with the
 * vector's public key. That is the check that speaks for a verifier built on a
 * different library.
 */

type Vector = {
  name?: string;
  seedHex: string;
  publicKey: string;
  keyId: string;
  request: { method: string; url: string; contentType: string; body: string };
  created: number;
  nonce: string;
  expected: { contentDigest: string; signatureInput: string; signature: string };
};

const here = fileURLToPath(new URL(".", import.meta.url));
const files = readdirSync(here).filter((name) => /^meme-owner-v1.*\.vectors\.json$/.test(name));
const vectors: Array<[string, Vector]> = files.flatMap((file) =>
  (JSON.parse(readFileSync(`${here}${file}`, "utf8")) as Vector[]).map(
    (vector, index) => [`${file} ${vector.name ?? index}`, vector] as [string, Vector],
  ),
);

function handBuiltSignatureBase(vector: Vector): string {
  const url = new URL(vector.request.url);
  const label = `${MEME_OWNER_SIGNATURE_PROFILE.label}=`;
  expect(vector.expected.signatureInput.startsWith(label)).toBe(true);
  return [
    `"@method": ${vector.request.method.toUpperCase()}`,
    `"@scheme": ${url.protocol.slice(0, -1)}`,
    `"@authority": ${url.host}`,
    `"@path": ${url.pathname}`,
    `"@query": ${url.search || "?"}`,
    `"content-type": ${vector.request.contentType}`,
    `"content-digest": ${vector.expected.contentDigest}`,
    `"@signature-params": ${vector.expected.signatureInput.slice(label.length)}`,
  ].join("\n");
}

describe("Meme interop vectors", () => {
  it("has Player One's own vectors, a GET without a query and a POST with one among them", () => {
    expect(files).toContain("meme-owner-v1.vectors.json");
    const names = vectors.map(
      ([, vector]) => `${vector.request.method} ${new URL(vector.request.url).search ? "q" : ""}`,
    );
    expect(names).toContain("GET ");
    expect(names).toContain("POST q");
  });

  it.each(vectors)("%s: the seed gives the vector's public key and key id", (_name, vector) => {
    const identity = identityFromSeed(vector.seedHex);
    expect(identity.publicKey).toBe(vector.publicKey);
    expect(identity.keyId).toBe(vector.keyId);
  });

  it.each(vectors)("%s: the signer reproduces the vector byte for byte", async (_name, vector) => {
    const identity = identityFromSeed(vector.seedHex);
    const headers = await signRequestWithProfile(MEME_OWNER_SIGNATURE_PROFILE, {
      method: vector.request.method,
      url: vector.request.url,
      body: vector.request.body,
      contentType: vector.request.contentType,
      keyId: identity.keyId,
      privateKeyPem: identity.privateKeyPem,
      nonce: vector.nonce,
      now: () => vector.created * 1000,
    });
    expect(headers["content-digest"]).toBe(vector.expected.contentDigest);
    expect(headers["signature-input"]).toBe(vector.expected.signatureInput);
    expect(headers.signature).toBe(vector.expected.signature);
  });

  it.each(vectors)("%s: the signature verifies over a hand-built RFC 9421 base", (_name, vector) => {
    const digest = crypto.createHash("sha256").update(vector.request.body, "utf8").digest("base64");
    expect(vector.expected.contentDigest).toBe(`sha-256=:${digest}:`);
    const publicKey = crypto.createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(vector.publicKey, "base64url")]),
      format: "der",
      type: "spki",
    });
    const signature = /^meme=:([A-Za-z0-9+/=]+):$/.exec(vector.expected.signature)?.[1];
    expect(signature).toBeDefined();
    const valid = crypto.verify(
      null,
      Buffer.from(handBuiltSignatureBase(vector), "utf8"),
      publicKey,
      Buffer.from(signature ?? "", "base64"),
    );
    expect(valid).toBe(true);
  });
});
