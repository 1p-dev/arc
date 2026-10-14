/**
 * Legacy plaintext storage for durable `user_prompt secret` values.
 *
 * New writes go to the encrypted Player One vault. These helpers retain the old
 * read contract while the compatibility bridge mirrors existing files.
 * Do not add new runtime callers of saveUserPromptCredential.
 */

import { mkdir, open, readFile, readdir, rename, unlink } from "fs/promises";
import path from "path";
import { resolveCredentialLayout } from "../config/credential-paths.js";

function resolveCredentialsRoot(): string {
  return resolveCredentialLayout().legacyUserPromptCredentialsDir;
}

/**
 * Names are taken from agent-supplied schema or user input. Restrict to
 * a conservative charset so the value can't escape the credentials dir
 * via traversal or land on a reserved name.
 */
export const USER_PROMPT_CREDENTIAL_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/i;

export interface SavedCredentialMeta {
  name: string;
  path: string;
  size: number;
  updatedAt: number;
}

export class InvalidCredentialNameError extends Error {
  constructor(name: string) {
    super(
      `Invalid credential name "${name}". Use letters, digits, dot, dash, underscore (max 128 chars, must start with alphanumeric).`,
    );
    this.name = "InvalidCredentialNameError";
  }
}

export function assertValidUserPromptCredentialName(name: string): void {
  if (!USER_PROMPT_CREDENTIAL_NAME_RE.test(name)) {
    throw new InvalidCredentialNameError(name);
  }
}

function pathFor(name: string): string {
  assertValidUserPromptCredentialName(name);
  return path.join(resolveCredentialsRoot(), name);
}

/**
 * Persist a plaintext credential. Atomic: writes to `<path>.tmp`, fsyncs,
 * then renames over the destination. Any prior value with the same name
 * is overwritten.
 */
export async function saveUserPromptCredential(name: string, value: string): Promise<SavedCredentialMeta> {
  assertValidUserPromptCredentialName(name);
  if (typeof value !== "string" || value.length === 0) {
    throw new Error("Credential value must be a non-empty string.");
  }

  await mkdir(resolveCredentialsRoot(), { recursive: true, mode: 0o700 });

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
  assertValidUserPromptCredentialName(name);
  try {
    return await readFile(pathFor(name), "utf-8");
  } catch (err: any) {
    if (err && err.code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

/** List all saved credential names. Returns an empty array if the dir doesn't exist. */
export async function listUserPromptCredentials(): Promise<SavedCredentialMeta[]> {
  let entries: string[];
  try {
    entries = await readdir(resolveCredentialsRoot());
  } catch (err: any) {
    if (err && err.code === "ENOENT") {
      return [];
    }
    throw err;
  }

  const out: SavedCredentialMeta[] = [];
  for (const entry of entries) {
    if (!USER_PROMPT_CREDENTIAL_NAME_RE.test(entry)) {
      continue;
    }
    if (entry.endsWith(".tmp")) {
      continue;
    }
    const full = path.join(resolveCredentialsRoot(), entry);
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
  assertValidUserPromptCredentialName(name);
  try {
    await unlink(pathFor(name));
    return true;
  } catch (err: any) {
    if (err && err.code === "ENOENT") {
      return false;
    }
    throw err;
  }
}

/** Path where credentials are stored. Exposed so tools can return it as a SecretRef. */
export function credentialsRoot(): string {
  return resolveCredentialsRoot();
}
