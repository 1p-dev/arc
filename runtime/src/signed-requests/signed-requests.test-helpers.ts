import crypto from "node:crypto";
import type { A2aIdentityResult } from "../a2a/identity.js";
import type { PlayerOneConfig } from "../config/types.player-one.js";
import { deriveDeviceIdFromPublicKey, publicKeyRawBase64UrlFromPem } from "../infra/device-identity.js";
import type { LookupFn } from "../infra/net/ssrf.js";

/** The DER prefix of a PKCS#8 Ed25519 private key; the 32-byte seed follows it. */
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

export type TestIdentity = { keyId: string; publicKey: string; publicKeyPem: string; privateKeyPem: string };

/** An Ed25519 key pair from a fixed 32-byte seed, as hex, with this runtime's key id. */
export function identityFromSeed(seedHex: string): TestIdentity {
  const seeded = crypto.createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, Buffer.from(seedHex, "hex")]),
    format: "der",
    type: "pkcs8",
  });
  const publicKeyPem = crypto.createPublicKey(seeded).export({ type: "spki", format: "pem" }).toString();
  const keyId = deriveDeviceIdFromPublicKey(publicKeyPem);
  if (!keyId) {
    throw new Error("test identity: no key id");
  }
  return {
    keyId,
    publicKey: publicKeyRawBase64UrlFromPem(publicKeyPem),
    publicKeyPem,
    privateKeyPem: seeded.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

export function identityResult(identity: TestIdentity): A2aIdentityResult {
  return { ok: true, identity: { ...identity, createdAtMs: 0 } };
}

/** Every secret spelling of a test identity, for asserting none of them leaked. */
export function secretSpellings(identity: TestIdentity): string[] {
  const der = crypto.createPrivateKey(identity.privateKeyPem).export({ type: "pkcs8", format: "der" });
  const seed = der.subarray(der.length - 32);
  const pemBody = identity.privateKeyPem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  return [pemBody, seed.toString("base64"), seed.toString("base64url"), seed.toString("hex")];
}

export const MEME_TEST_ORIGIN = "https://us.meme.example";

export function memeTestConfig(overrides: { enabled?: boolean; pathPrefixes?: string[] } = {}): PlayerOneConfig {
  return {
    signedRequests: {
      destinations: {
        meme: {
          origin: MEME_TEST_ORIGIN,
          pathPrefixes: overrides.pathPrefixes ?? ["/owner/", "/v1/"],
          profile: "meme-owner-v1",
          label: "Meme",
          enabled: overrides.enabled ?? true,
        },
      },
    },
  } as PlayerOneConfig;
}

/** A resolver that answers one public address for any name, for the outbound guard. */
export const publicLookup: LookupFn = (async () => [{ address: "93.184.216.34", family: 4 }]) as unknown as LookupFn;
