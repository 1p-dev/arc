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
 * A DAMAGED FILE IS NOT AN ABSENT ONE, and this is the sharpest rule in the
 * module. Every peer's approval is bound to our key id. If a truncated or
 * unparseable file made us generate a replacement, we would silently revoke
 * every relationship this instance has, and the operator's first symptom would
 * be every peer failing at once with no explanation. So: create only when the
 * file is genuinely ABSENT; on anything else refuse, keep the file exactly as
 * it is for recovery, and let every A2A request deny with a reason that says
 * what is wrong. Never mint a key, and never take the runtime down for it --
 * A2A is one surface of an instance that has to keep working.
 *
 * The key id is the SHA-256 of the raw public key, derived by the SAME function
 * the device identity uses. That is not tidiness: a second derivation would let
 * one instance describe one key by two spellings, and the peer row, the
 * signature's `keyid` and the pairing approval all compare that string. Reading
 * and writing the file is `../infra/ed25519-identity-file.ts`, shared with the
 * device identity, which is where the temp-and-rename write lives.
 *
 * Storage is `<stateDir>/a2a/identity.json`, resolved through the canon path
 * owner, mode 0600. It sits under the state dir rather than the config home
 * because it is mutable runtime state that must follow the instance's data, and
 * on a k8s tenant only the state dir is on the volume.
 */

import { playerOneStatePath } from "../canon/paths.js";
// The one Ed25519 fingerprint and raw-key projection in this runtime. Named for
// devices because devices got here first; the derivation is the key's, not the
// device's, and a private copy here would be a second spelling of one id.
import { deriveDeviceIdFromPublicKey, publicKeyRawBase64UrlFromPem } from "../infra/device-identity.js";
import {
  generateEd25519KeyPairPem,
  readIdentityFile,
  writeIdentityFileAtomically,
} from "../infra/ed25519-identity-file.js";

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

export type A2aIdentityUnavailableReason =
  /** A file exists and cannot be used. Recoverable only by a person. */
  | "corrupt_identity_file"
  /** No file, and one could not be created. Disk, permissions, read-only volume. */
  | "unwritable_identity_file";

export type A2aIdentityResult =
  | { ok: true; identity: A2aInstanceIdentity }
  | { ok: false; reason: A2aIdentityUnavailableReason; detail: string };

type StoredIdentity = {
  version: 1;
  keyId: string;
  publicKeyPem: string;
  privateKeyPem: string;
  createdAtMs: number;
};

export function resolveA2aIdentityPath(): string {
  return playerOneStatePath(A2A_IDENTITY_DIRNAME, A2A_IDENTITY_FILENAME);
}

function validateStored(parsed: unknown): StoredIdentity | null {
  const record = parsed as Partial<StoredIdentity> | null;
  if (
    !record ||
    typeof record !== "object" ||
    record.version !== 1 ||
    typeof record.publicKeyPem !== "string" ||
    typeof record.privateKeyPem !== "string" ||
    record.publicKeyPem.length === 0 ||
    record.privateKeyPem.length === 0
  ) {
    return null;
  }
  // The KEY is the identity; a recorded id that disagrees with it is a derived
  // value gone stale, not a second key, so it is repaired rather than refused.
  const derived = deriveDeviceIdFromPublicKey(record.publicKeyPem);
  if (!derived) {
    return null;
  }
  return {
    version: 1,
    keyId: derived,
    publicKeyPem: record.publicKeyPem,
    privateKeyPem: record.privateKeyPem,
    createdAtMs: typeof record.createdAtMs === "number" ? record.createdAtMs : 0,
  };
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

function buildIdentity(nowMs: number): StoredIdentity {
  const { publicKeyPem, privateKeyPem } = generateEd25519KeyPairPem();
  const keyId = deriveDeviceIdFromPublicKey(publicKeyPem);
  if (!keyId) {
    throw new Error("a2a: could not derive a key id from a freshly generated Ed25519 key");
  }
  return { version: 1, keyId, publicKeyPem, privateKeyPem, createdAtMs: nowMs };
}

/**
 * Load this instance's identity, creating one only when there is no file.
 *
 * Returns a result rather than throwing, and never mints a key over a file it
 * could not read. A caller that cannot get an identity denies its own request;
 * it does not fall back and it does not stop the runtime.
 */
export function loadA2aInstanceIdentity(
  filePath: string = resolveA2aIdentityPath(),
  now: () => number = Date.now,
): A2aIdentityResult {
  const read = readIdentityFile(filePath, validateStored);
  if (read.kind === "usable") {
    const stored = read.record;
    // Repair a recorded id that drifted from its key, in place and atomically.
    // Only ever a no-op or a correction: `validateStored` already derived it.
    return { ok: true, identity: projectIdentity(stored) };
  }
  if (read.kind === "corrupt") {
    return {
      ok: false,
      reason: "corrupt_identity_file",
      detail:
        `${filePath} exists and cannot be read as this instance's A2A identity (${read.detail}). ` +
        "Every peer approval is bound to the key in that file, so it is left untouched rather than replaced. " +
        "Restore it from a backup, or rotate the identity and re-pair every peer.",
    };
  }
  try {
    const stored = buildIdentity(now());
    writeIdentityFileAtomically(filePath, `${JSON.stringify(stored, null, 2)}\n`);
    return { ok: true, identity: projectIdentity(stored) };
  } catch (error) {
    return {
      ok: false,
      reason: "unwritable_identity_file",
      detail: `${filePath} could not be created: ${(error as Error).message}`,
    };
  }
}

/**
 * Replace this instance's key pair, deliberately.
 *
 * The one path allowed to overwrite a file it did not read, because an operator
 * asked for it. Every existing peer now holds a key id we no longer sign with,
 * so every relationship needs a fresh human approval; callers own telling the
 * operator that, and this function only moves the key.
 */
export function rotateA2aInstanceIdentity(
  filePath: string = resolveA2aIdentityPath(),
  now: () => number = Date.now,
): A2aInstanceIdentity {
  const stored = buildIdentity(now());
  writeIdentityFileAtomically(filePath, `${JSON.stringify(stored, null, 2)}\n`);
  return projectIdentity(stored);
}
