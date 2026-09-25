import crypto from "node:crypto";
import path from "node:path";
import { resolveStateDir } from "../config/paths.js";
import { generateEd25519KeyPairPem, readIdentityFile, writeIdentityFileAtomically } from "./ed25519-identity-file.js";

export type DeviceIdentity = {
  deviceId: string;
  publicKeyPem: string;
  privateKeyPem: string;
};

type StoredIdentity = {
  version: 1;
  deviceId: string;
  publicKeyPem: string;
  privateKeyPem: string;
  createdAtMs: number;
};

function resolveDefaultIdentityPath(): string {
  return path.join(resolveStateDir(), "identity", "device.json");
}

/**
 * The 12-byte DER prefix an Ed25519 SPKI key carries before its 32 raw bytes.
 * Exported because `../a2a/request-auth.ts` rebuilds a public key from raw
 * bytes and must use the same prefix rather than restating it.
 */
export const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function base64UrlEncode(buf: Buffer): string {
  return buf.toString("base64").replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/g, "");
}

function base64UrlDecode(input: string): Buffer {
  const normalized = input.replaceAll("-", "+").replaceAll("_", "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  return Buffer.from(padded, "base64");
}

function derivePublicKeyRaw(publicKeyPem: string): Buffer {
  const key = crypto.createPublicKey(publicKeyPem);
  const spki = key.export({ type: "spki", format: "der" }) as Buffer;
  if (
    spki.length === ED25519_SPKI_PREFIX.length + 32 &&
    spki.subarray(0, ED25519_SPKI_PREFIX.length).equals(ED25519_SPKI_PREFIX)
  ) {
    return spki.subarray(ED25519_SPKI_PREFIX.length);
  }
  return spki;
}

function fingerprintPublicKey(publicKeyPem: string): string {
  const raw = derivePublicKeyRaw(publicKeyPem);
  return crypto.createHash("sha256").update(raw).digest("hex");
}

function generateIdentity(): DeviceIdentity {
  const { publicKeyPem, privateKeyPem } = generateEd25519KeyPairPem();
  return { deviceId: fingerprintPublicKey(publicKeyPem), publicKeyPem, privateKeyPem };
}

export function loadOrCreateDeviceIdentity(filePath: string = resolveDefaultIdentityPath()): DeviceIdentity {
  const read = readIdentityFile(filePath, (parsed): StoredIdentity | null => {
    const record = parsed as Partial<StoredIdentity> | null;
    return record &&
      typeof record === "object" &&
      record.version === 1 &&
      typeof record.deviceId === "string" &&
      typeof record.publicKeyPem === "string" &&
      typeof record.privateKeyPem === "string"
      ? (record as StoredIdentity)
      : null;
  });

  if (read.kind === "usable") {
    const parsed = read.record;
    const derivedId = fingerprintPublicKey(parsed.publicKeyPem);
    if (derivedId && derivedId !== parsed.deviceId) {
      const updated: StoredIdentity = { ...parsed, deviceId: derivedId };
      writeIdentityFileAtomically(filePath, `${JSON.stringify(updated, null, 2)}\n`);
      return {
        deviceId: derivedId,
        publicKeyPem: parsed.publicKeyPem,
        privateKeyPem: parsed.privateKeyPem,
      };
    }
    return {
      deviceId: parsed.deviceId,
      publicKeyPem: parsed.publicKeyPem,
      privateKeyPem: parsed.privateKeyPem,
    };
  }

  // A device REGENERATES on a damaged file, deliberately and unlike the A2A
  // instance identity next door. A device that cannot read its key has nothing
  // bound to it but its own pairing, and pairing again is a thing its owner can
  // do; an instance key carries every peer's approval, so that one refuses.
  const identity = generateIdentity();
  const stored: StoredIdentity = {
    version: 1,
    deviceId: identity.deviceId,
    publicKeyPem: identity.publicKeyPem,
    privateKeyPem: identity.privateKeyPem,
    createdAtMs: Date.now(),
  };
  writeIdentityFileAtomically(filePath, `${JSON.stringify(stored, null, 2)}\n`);
  return identity;
}

/**
 * The device id stored at `filePath`, or undefined when no usable identity is
 * there. Never writes: unlike loadOrCreateDeviceIdentity it neither mints nor
 * repairs a key, so a reader that only needs the instance's stable name cannot
 * change its identity.
 */
export function readDeviceIdentityId(filePath: string = resolveDefaultIdentityPath()): string | undefined {
  const read = readIdentityFile(filePath, (parsed): string | null => {
    const record = parsed as Partial<StoredIdentity> | null;
    return record && typeof record === "object" && typeof record.deviceId === "string" && record.deviceId
      ? record.deviceId
      : null;
  });
  return read.kind === "usable" ? read.record : undefined;
}

export function signDevicePayload(privateKeyPem: string, payload: string): string {
  const key = crypto.createPrivateKey(privateKeyPem);
  const sig = crypto.sign(null, Buffer.from(payload, "utf8"), key);
  return base64UrlEncode(sig);
}

export function normalizeDevicePublicKeyBase64Url(publicKey: string): string | null {
  try {
    if (publicKey.includes("BEGIN")) {
      return base64UrlEncode(derivePublicKeyRaw(publicKey));
    }
    const raw = base64UrlDecode(publicKey);
    if (raw.length === 0) {
      return null;
    }
    return base64UrlEncode(raw);
  } catch {
    return null;
  }
}

export function deriveDeviceIdFromPublicKey(publicKey: string): string | null {
  try {
    const raw = publicKey.includes("BEGIN") ? derivePublicKeyRaw(publicKey) : base64UrlDecode(publicKey);
    if (raw.length === 0) {
      return null;
    }
    return crypto.createHash("sha256").update(raw).digest("hex");
  } catch {
    return null;
  }
}

export function publicKeyRawBase64UrlFromPem(publicKeyPem: string): string {
  return base64UrlEncode(derivePublicKeyRaw(publicKeyPem));
}

export function verifyDeviceSignature(publicKey: string, payload: string, signatureBase64Url: string): boolean {
  try {
    const key = publicKey.includes("BEGIN")
      ? crypto.createPublicKey(publicKey)
      : crypto.createPublicKey({
          key: Buffer.concat([ED25519_SPKI_PREFIX, base64UrlDecode(publicKey)]),
          type: "spki",
          format: "der",
        });
    const sig = (() => {
      try {
        return base64UrlDecode(signatureBase64Url);
      } catch {
        return Buffer.from(signatureBase64Url, "base64");
      }
    })();
    return crypto.verify(null, Buffer.from(payload, "utf8"), key, sig);
  } catch {
    return false;
  }
}
