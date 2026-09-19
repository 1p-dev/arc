/**
 * This instance's own A2A identity: one Ed25519 key pair, held for life, used
 * to prove possession on every request in either direction.
 *
 * One key per INSTANCE, not one per relationship. `docs/access.md` is explicit
 * about this: an instance authenticates every peer relationship it has with the
 * same private key, and reusing the identity never reuses an approval. Grants
 * are separate rows with separate ids (`../canon/a2a-grant-state.ts`), so two
 * instances that import each other end up with two grants over one key pair on
 * each side.
 *
 * The key id is the SHA-256 of the raw public key, derived by the SAME function
 * the device identity uses. That is not tidiness: a second derivation would let
 * one instance describe one key by two spellings, and the peer row, the
 * signature's `keyid` and the pairing approval all compare that string.
 *
 * Storage is `<stateDir>/a2a/identity.json`, resolved through the canon path
 * owner, mode 0600, never a hand-built path. It sits under the state dir rather
 * than the config home because it is mutable runtime state that must follow the
 * instance's data, and on a k8s tenant only the state dir is on the volume.
 *
 * Rotation: writing a new file gives this instance a new key id, which every
 * peer sees as an unknown key. Their side fails closed and a human re-pairs.
 * There is deliberately no path that accepts a new key because an Agent Card
 * advertised one.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { easyStatePath } from "../canon/paths.js";
// The one Ed25519 fingerprint and raw-key projection in this runtime. Named for
// devices because devices got here first; the derivation is the key's, not the
// device's, and a private copy here would be a second spelling of one id.
import { deriveDeviceIdFromPublicKey, publicKeyRawBase64UrlFromPem } from "../infra/device-identity.js";

export const A2A_IDENTITY_DIRNAME = "a2a";
export const A2A_IDENTITY_FILENAME = "identity.json";

export type A2aInstanceIdentity = {
  /** SHA-256 hex of the raw public key. The `keyid` every signature carries. */
  keyId: string;
  /** Raw Ed25519 public key, base64url. What a peer stores for us. */
  publicKey: string;
  publicKeyPem: string;
  privateKeyPem: string;
  createdAtMs: number;
};

type StoredIdentity = {
  version: 1;
  keyId: string;
  publicKeyPem: string;
  privateKeyPem: string;
  createdAtMs: number;
};

export function resolveA2aIdentityPath(): string {
  return easyStatePath(A2A_IDENTITY_DIRNAME, A2A_IDENTITY_FILENAME);
}

function writeIdentityFile(filePath: string, stored: StoredIdentity): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(stored, null, 2)}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // best-effort: a filesystem without POSIX modes still holds the key.
  }
}

function projectIdentity(stored: StoredIdentity): A2aInstanceIdentity {
  return {
    keyId: stored.keyId,
    publicKey: publicKeyRawBase64UrlFromPem(stored.publicKeyPem),
    publicKeyPem: stored.publicKeyPem,
    privateKeyPem: stored.privateKeyPem,
    createdAtMs: stored.createdAtMs,
  };
}

function generateIdentity(nowMs: number): StoredIdentity {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }) as string;
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }) as string;
  const keyId = deriveDeviceIdFromPublicKey(publicKeyPem);
  if (!keyId) {
    throw new Error("a2a: could not derive a key id from a freshly generated Ed25519 key");
  }
  return { version: 1, keyId, publicKeyPem, privateKeyPem, createdAtMs: nowMs };
}

/**
 * Load this instance's identity, creating it on first use.
 *
 * A stored key id that disagrees with the key is repaired in place, exactly as
 * the device identity does: the KEY is the identity, the recorded id is a
 * derived convenience, and a divergence means a hand edit or a partial write
 * rather than a second key.
 */
export function loadOrCreateA2aInstanceIdentity(
  filePath: string = resolveA2aIdentityPath(),
  now: () => number = Date.now,
): A2aInstanceIdentity {
  try {
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as StoredIdentity;
      if (
        parsed?.version === 1 &&
        typeof parsed.publicKeyPem === "string" &&
        typeof parsed.privateKeyPem === "string"
      ) {
        const derived = deriveDeviceIdFromPublicKey(parsed.publicKeyPem);
        if (derived && derived !== parsed.keyId) {
          const repaired: StoredIdentity = { ...parsed, keyId: derived };
          writeIdentityFile(filePath, repaired);
          return projectIdentity(repaired);
        }
        if (derived) {
          return projectIdentity(parsed);
        }
      }
    }
  } catch {
    // An unreadable or corrupt file is replaced. Every peer then sees an
    // unknown key and re-pairs, which is the documented trust path; silently
    // continuing without an identity is the outcome that must not happen.
  }

  const stored = generateIdentity(now());
  writeIdentityFile(filePath, stored);
  return projectIdentity(stored);
}

/**
 * Replace this instance's key pair.
 *
 * Every existing peer now holds a key id we no longer sign with, so every
 * relationship needs a fresh human approval. Callers own telling the operator
 * that; this function only moves the key.
 */
export function rotateA2aInstanceIdentity(
  filePath: string = resolveA2aIdentityPath(),
  now: () => number = Date.now,
): A2aInstanceIdentity {
  const stored = generateIdentity(now());
  writeIdentityFile(filePath, stored);
  return projectIdentity(stored);
}
