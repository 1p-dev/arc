/**
 * Persistent credential store for `user_prompt secret` fields with the
 * `persist` option ticked.
 *
 * Distinct from the in-memory `vault.ts` (which is a chat-redaction layer
 * with a 2-min TTL). This module provides durable on-disk storage for
 * user-supplied secrets that need to survive restarts -- e.g. SSH server
 * passwords, deploy keys, third-party service credentials that no
 * dedicated provider/extension owns.
 *
 * Mirrors the per-extension credential pattern used by Matrix, Zalo, and
 * the OpenClaw web provider: one file per credential under
 * `~/.openclaw/credentials/user-prompt/<name>`, atomic write + fsync,
 * 0600 file mode, 0700 directory mode. The file contents are the raw
 * plaintext value (no JSON wrapper) so the file path doubles as a
 * `{type:"file", path:"..."}` SecretRef target consumable by any
 * subsystem that already speaks file-based SecretRefs (email channel,
 * etc).
 */

import { mkdir, open, readFile, readdir, rename, unlink } from "fs/promises";
import { homedir } from "os";
import path from "path";

const CREDENTIALS_ROOT = path.join(homedir(), ".openclaw", "credentials", "user-prompt");

/**
 * Names are taken from agent-supplied schema or user input. Restrict to
 * a conservative charset so the value can't escape the credentials dir
 * via traversal or land on a reserved name.
 */
const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/i;

export interface SavedCredentialMeta {
  name: string;
  path: string;
  size: number;
  updatedAt: number;
}

export class InvalidCredentialNameError extends Error {
  constructor(name: string) {
    super(`Invalid credential name "${name}". Use letters, digits, dot, dash, underscore (max 128 chars, must start with alphanumeric).`);
    this.name = "InvalidCredentialNameError";
  }
}

function assertValidName(name: string): void {
  if (!NAME_RE.test(name)) throw new InvalidCredentialNameError(name);
}

function pathFor(name: string): string {
  assertValidName(name);
  return path.join(CREDENTIALS_ROOT, name);
}

/**
 * Persist a plaintext credential. Atomic: writes to `<path>.tmp`, fsyncs,
 * then renames over the destination. Any prior value with the same name
 * is overwritten.
 */
export async function saveUserPromptCredential(name: string, value: string): Promise<SavedCredentialMeta> {
  assertValidName(name);
  if (typeof value !== "string" || value.length === 0) {
    throw new Error("Credential value must be a non-empty string.");
  }

  await mkdir(CREDENTIALS_ROOT, { recursive: true, mode: 0o700 });

  const dest = pathFor(name);
  const tmp = `${dest}.tmp`;

  // Open with O_TRUNC + 0600 so the tmp file is owner-only from creation;
  // fsync before rename so a crash can't leave an empty file in place.
  const fh = await open(tmp, "w", 0o600);
  try {
    await fh.writeFile(value, "utf-8");
    await fh.sync();
  } finally {
    await fh.close();
  }

  await rename(tmp, dest);

  return {
    name,
    path: dest,
    size: Buffer.byteLength(value, "utf-8"),
    updatedAt: Date.now(),
  };
}

/**
 * Read a saved credential. Returns `null` when no credential is saved
 * under that name. Surfaces all other errors (permission, IO).
 */
export async function readUserPromptCredential(name: string): Promise<string | null> {
  assertValidName(name);
  try {
    return await readFile(pathFor(name), "utf-8");
  } catch (err: any) {
    if (err && err.code === "ENOENT") return null;
    throw err;
  }
}

/** List all saved credential names. Returns an empty array if the dir doesn't exist. */
export async function listUserPromptCredentials(): Promise<SavedCredentialMeta[]> {
  let entries: string[];
  try {
    entries = await readdir(CREDENTIALS_ROOT);
  } catch (err: any) {
    if (err && err.code === "ENOENT") return [];
    throw err;
  }

  const out: SavedCredentialMeta[] = [];
  for (const entry of entries) {
    if (!NAME_RE.test(entry)) continue;
    if (entry.endsWith(".tmp")) continue;
    const full = path.join(CREDENTIALS_ROOT, entry);
    try {
      const buf = await readFile(full);
      out.push({ name: entry, path: full, size: buf.byteLength, updatedAt: 0 });
    } catch {
      // Skip unreadable entries rather than failing the whole list.
    }
  }
  return out;
}

/** Delete a saved credential. Returns true if removed, false if not found. */
export async function deleteUserPromptCredential(name: string): Promise<boolean> {
  assertValidName(name);
  try {
    await unlink(pathFor(name));
    return true;
  } catch (err: any) {
    if (err && err.code === "ENOENT") return false;
    throw err;
  }
}

/** Path where credentials are stored. Exposed so tools can return it as a SecretRef. */
export function credentialsRoot(): string {
  return CREDENTIALS_ROOT;
}
