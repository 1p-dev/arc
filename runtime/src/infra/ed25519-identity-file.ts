/**
 * How this runtime keeps an Ed25519 identity on disk.
 *
 * Two callers, one mechanism: the paired-device identity in
 * `./device-identity.ts` and the A2A instance identity in `../a2a/identity.ts`.
 * They differ in exactly one decision -- what a damaged file means -- and that
 * decision stays with each of them, because the answers are genuinely
 * different and both are correct. A device that cannot read its key has
 * nothing to lose by making a new one and pairing again. An instance that
 * cannot read its key has every peer's approval bound to the old one, so
 * minting a replacement silently revokes every relationship it has.
 *
 * WHAT WAS WRONG. The write was `writeFileSync` straight onto the live path.
 * A crash, a full disk or a container killed mid-write leaves a truncated
 * file, and both readers treated a truncated file as "no identity" and
 * generated a new key. Measured four ways by the chunk A review: truncated,
 * empty, wrong version and key-missing all minted a new key. The write here is
 * temp-and-rename, so a reader sees either the whole old file or the whole new
 * one and never a half of either, and the read distinguishes ABSENT from
 * CORRUPT so each caller can answer its own way.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** Owner read/write only. A private key is not a world-readable file. */
export const ED25519_IDENTITY_FILE_MODE = 0o600;

export type Ed25519KeyPairPem = { publicKeyPem: string; privateKeyPem: string };

export function generateEd25519KeyPairPem(): Ed25519KeyPairPem {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  return {
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }) as string,
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }) as string,
  };
}

/**
 * Write the identity so a reader never sees half of it.
 *
 * The temp file is created in the same directory, so the rename is within one
 * filesystem and is therefore atomic. The mode is set on the temp file before
 * the rename, so the key is never briefly world-readable at its real path.
 */
export function writeIdentityFileAtomically(filePath: string, contents: string): void {
  const directory = path.dirname(filePath);
  fs.mkdirSync(directory, { recursive: true });
  const temporary = path.join(directory, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.writeFileSync(temporary, contents, { mode: ED25519_IDENTITY_FILE_MODE });
    try {
      fs.chmodSync(temporary, ED25519_IDENTITY_FILE_MODE);
    } catch {
      // A filesystem without POSIX modes still holds the key.
    }
    fs.renameSync(temporary, filePath);
  } catch (error) {
    try {
      fs.rmSync(temporary, { force: true });
    } catch {
      // Best effort: a stray temp file is harmless next to a failed write.
    }
    throw error;
  }
}

export type IdentityFileRead<TRecord> =
  /** No file. The caller may create one. */
  | { kind: "absent" }
  | { kind: "usable"; record: TRecord }
  /** A file exists and cannot be used. NEVER the same answer as absent. */
  | { kind: "corrupt"; detail: string };

/**
 * Read an identity file, telling absent and damaged apart.
 *
 * `validate` returns the typed record or null; null means the file parsed as
 * JSON but is not an identity this build can use, which is corruption and not
 * absence. Collapsing those two is the defect this signature exists to
 * prevent.
 */
export function readIdentityFile<TRecord>(
  filePath: string,
  validate: (parsed: unknown) => TRecord | null,
): IdentityFileRead<TRecord> {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { kind: "absent" };
    }
    return { kind: "corrupt", detail: `unreadable: ${(error as Error).message}` };
  }
  if (raw.trim().length === 0) {
    return { kind: "corrupt", detail: "empty file" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    return { kind: "corrupt", detail: `not JSON: ${(error as Error).message}` };
  }
  const record = validate(parsed);
  return record ? { kind: "usable", record } : { kind: "corrupt", detail: "not a usable identity record" };
}
