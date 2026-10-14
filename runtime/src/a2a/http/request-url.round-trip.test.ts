/**
 * One signed request over a real socket, verified the way the route verifies
 * it.
 *
 * WHY THIS EXISTS. Every other test of the profile hands the verifier the same
 * URL string the signer signed, so all of them pass while the INGRESS
 * reconstructs a different one -- which is exactly what happened: the moved
 * reconstruction parsed `req.url` with no base, a raw `node:http` path threw,
 * and every A2A request was refused as `bad_signature` with a signature that
 * was perfectly good. The two-instance end-to-end test found it in three
 * minutes; this finds it in under a second, and it is the cheapest test that
 * can, because the defect lives in the join between the signer, the socket and
 * the resolver.
 */

import http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withEnvAsync } from "../../test-utils/env.js";
import { createA2aTestKeys } from "../a2a.test-helpers.js";
import { A2A_OUTBOUND_CAPS } from "../outbound-fetch.js";
import { signA2aRequest, verifyA2aRequestSignature, type A2aSignatureVerification } from "../request-auth.js";
import { createA2aSignedFetch } from "../signed-fetch.js";
import { resolveA2aRequestUrl } from "./request-url.js";

const keys = createA2aTestKeys();
let server: http.Server;
let origin: string;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      void (async () => {
        const resolved = resolveA2aRequestUrl(req);
        if (!resolved.ok) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, reason: "wrong_origin", detail: resolved.detail }));
          return;
        }
        const verification = await verifyA2aRequestSignature({
          method: req.method ?? "POST",
          url: resolved.url,
          headers: req.headers,
          body: Buffer.concat(chunks).toString("utf8"),
          lookupPeerPublicKey: (keyId) => (keyId === keys.keyId ? keys.publicKey : null),
        });
        res.writeHead(verification.ok ? 200 : 401, { "content-type": "application/json" });
        res.end(JSON.stringify(verification));
      })();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("the probe server did not bind a port");
  }
  origin = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function post(path: string): Promise<A2aSignatureVerification> {
  return await withEnvAsync({ PLAYER_ONE_GATEWAY_PUBLIC_URL: origin }, async () => {
    const signedFetch = createA2aSignedFetch({
      identity: keys,
      destination: { origin, personApprovedOrigin: true },
      caps: A2A_OUTBOUND_CAPS.pairing,
    });
    const response = await signedFetch(`${origin}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hostAgentId: "main" }),
    });
    return (await response.json()) as A2aSignatureVerification;
  });
}

describe("a signed A2A request over a socket", () => {
  it("verifies against the URL the route reconstructs", async () => {
    await expect(post("/__a2a__/pair/request")).resolves.toMatchObject({ ok: true, keyId: keys.keyId });
  });

  it("verifies on a path with a query, which is signed too", async () => {
    await expect(post("/__a2a__/pair/status?after=7")).resolves.toMatchObject({ ok: true });
  });

  it("refuses a signature minted for another path", async () => {
    // The proof that `@path` is bound and not merely listed: the signature is
    // good, the body is the signed body, and only the target moved.
    const body = JSON.stringify({ hostAgentId: "main" });
    const headers = await signA2aRequest({
      method: "POST",
      url: `${origin}/__a2a__/pair/request`,
      body,
      keyId: keys.keyId,
      privateKeyPem: keys.privateKeyPem,
    });
    const refused = await withEnvAsync({ PLAYER_ONE_GATEWAY_PUBLIC_URL: origin }, async () => {
      const response = await fetch(`${origin}/__a2a__/pair/status`, { method: "POST", headers, body });
      return (await response.json()) as A2aSignatureVerification;
    });
    expect(refused).toMatchObject({ ok: false, reason: "bad_signature" });
  });

  it("refuses when the instance answers for a different origin", async () => {
    const wrong = await withEnvAsync({ PLAYER_ONE_GATEWAY_PUBLIC_URL: "https://elsewhere.test" }, async () => {
      const signedFetch = createA2aSignedFetch({
        identity: keys,
        destination: { origin, personApprovedOrigin: true },
        caps: A2A_OUTBOUND_CAPS.pairing,
      });
      const response = await signedFetch(`${origin}/__a2a__/pair/request`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      return (await response.json()) as { reason?: string };
    });
    expect(wrong.reason).toBe("wrong_origin");
  });
});
