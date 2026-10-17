import fs from "node:fs/promises";
import path from "node:path";
import { createAsyncLock, resolvePairingPaths, writeJsonAtomic } from "./pairing-files.js";

/**
 * The password users of an installation that signs people in with a password
 * (a self-hosted install), kept across a restart.
 *
 * The auth service keeps its roster in memory, because the gateway reads users
 * synchronously. Until 2026-10-17 only the seed user was rebuilt at boot, from
 * the environment, so a user created or changed through `/api/users` was lost
 * at every restart and their sessions refused (#1). Platform users are rebuilt
 * from `platform-sessions.json`; this file is the password half of the roster.
 *
 * A record holds the id, the username, the role, the creation time and the
 * scrypt record: the salt, the derived key and the parameters they were
 * derived with. Never a password. The seed user is the record whose id is
 * `seed-user`; the id is the only thing that says so, and there is no flag to
 * disagree with it. The file lives in the same `devices/` folder as the
 * session mirror, under the same atomic writes and the family's lock, mode
 * 0600; it is a secret path for backups and the agent file tools cannot reach
 * it, like the rest of `devices/`.
 *
 * Loading is strict, because whatever this file names can sign in. An id is
 * the seed user's or a UUID, which is all the service ever mints, so no id can
 * carry a path or a header; each field has a length bound; the whole file is
 * bounded in size. A record is rebuilt field by field, so a field this build
 * does not know is not kept. The id shape does not tell a password user from
 * a platform one, since a platform subject is a UUID too: platform users stay
 * out of this file because they have no password and the service never gives
 * them one. When and whether the seed user is written, and which well-formed
 * records are carried rather than signed in, is the service's rule
 * (`player-one-auth-service.ts`), not this file's.
 */

export const AUTH_USERS_FILE_VERSION = 1;
/** The seed user's id, the one password user whose id is not a UUID. */
export const SEED_USER_ID = "seed-user";
/** A file larger than this is not read: a roster of thousands of users fits in a fraction of it. */
export const AUTH_USERS_FILE_MAX_BYTES = 4 * 1024 * 1024;
/** Bounds the API applies on the way in, so every user it accepts is one this file can bring back. */
export const AUTH_USERNAME_MAX_LENGTH = 256;
export const AUTH_ROLE_MAX_LENGTH = 64;
const CREATED_AT_MAX_LENGTH = 64;
/** Base64 of a 16-byte salt or a 32-byte key is 24 or 44 characters; this leaves room and nothing more. */
const PASSWORD_FIELD_MAX_LENGTH = 512;
/** `randomUUID()`'s shape, which is how `createUser` names a user. */
const USER_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A scrypt record as the file holds it. The service checks the parameters against its own before using one. */
export type StoredPasswordHash = {
  scheme: "scrypt";
  N: number;
  r: number;
  p: number;
  /** Base64. */
  salt: string;
  /** Base64 of the derived key. */
  hash: string;
};

export type AuthUserRecord = {
  id: string;
  username: string;
  role: string;
  createdAt: string;
  password: StoredPasswordHash; // secret-scan-ok: type only, a derived key and never a password
};

export type AuthUsersFile = {
  version: typeof AUTH_USERS_FILE_VERSION;
  users: AuthUserRecord[];
};

/**
 * What a boot found. `missing` is a first start, or an install that never
 * changed a user. `unreadable` is a file that exists and cannot be trusted as
 * a roster, with the reason in words for the log: the service then signs
 * nobody in from it and leaves it as it is.
 */
export type LoadedAuthUsers =
  | { status: "missing" }
  | { status: "loaded"; users: AuthUserRecord[]; refused: number }
  | { status: "unreadable"; reason: string };

const withLock = createAsyncLock();

export function resolveAuthUsersPath(baseDir?: string): string {
  return path.join(resolvePairingPaths(baseDir, "devices").dir, "auth-users.json");
}

/** A username the roster can hold: not blank, and within the bound. */
export function isAcceptableAuthUsername(username: string): boolean {
  return username.trim().length > 0 && username.length <= AUTH_USERNAME_MAX_LENGTH;
}

/** A role the roster can hold: not blank, and within the bound. */
export function isAcceptableAuthRole(role: string): boolean {
  return role.trim().length > 0 && role.length <= AUTH_ROLE_MAX_LENGTH;
}

/**
 * An id this file may name: the seed user's, or a UUID like those `createUser`
 * mints. A shape check only: a platform subject passes it too, so it never
 * says whether a user has a password or is the platform's.
 */
function isRosterIdShape(id: string): boolean {
  return id === SEED_USER_ID || USER_UUID_PATTERN.test(id);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** Base64 that decodes to something and encodes back to exactly itself, so nothing rides along in the padding or the whitespace. */
function isCanonicalBase64(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > PASSWORD_FIELD_MAX_LENGTH) {
    return false;
  }
  return Buffer.from(value, "base64").toString("base64") === value;
}

function normalizePassword(entry: unknown): StoredPasswordHash | null {
  if (!isPlainObject(entry) || entry.scheme !== "scrypt") {
    return null;
  }
  const { N, r, p, salt, hash } = entry;
  if (!isPositiveInteger(N) || !isPositiveInteger(r) || !isPositiveInteger(p)) {
    return null;
  }
  if (!isCanonicalBase64(salt) || !isCanonicalBase64(hash)) {
    return null;
  }
  return { scheme: "scrypt", N, r, p, salt, hash };
}

/**
 * One record in the shape the service can use, or null. A fresh object is
 * built field by field, so nothing else the file carried reaches the roster,
 * or the file again when the service writes this record back.
 */
function normalizeRecord(entry: unknown): AuthUserRecord | null {
  if (!isPlainObject(entry)) {
    return null;
  }
  const { id, username, role, createdAt } = entry;
  if (typeof id !== "string" || !isRosterIdShape(id)) {
    return null;
  }
  if (typeof username !== "string" || !isAcceptableAuthUsername(username)) {
    return null;
  }
  if (typeof role !== "string" || !isAcceptableAuthRole(role)) {
    return null;
  }
  if (
    typeof createdAt !== "string" ||
    createdAt.length > CREATED_AT_MAX_LENGTH ||
    !Number.isFinite(Date.parse(createdAt))
  ) {
    return null;
  }
  const password = normalizePassword(entry.password); // secret-scan-ok: validates the stored scrypt record, holds no value of its own
  if (!password) {
    return null;
  }
  return { id, username, role, createdAt, password };
}

async function readRosterText(file: string): Promise<{ text: string } | { unreadable: string }> {
  // Not a link and not a folder: the roster is a file this process wrote, and
  // a link in its place is somebody else's choice of what signs in.
  const linkInfo = await fs.lstat(file);
  if (!linkInfo.isFile()) {
    return { unreadable: "not a regular file" };
  }
  const handle = await fs.open(file, "r");
  try {
    const info = await handle.stat();
    if (info.size > AUTH_USERS_FILE_MAX_BYTES) {
      return { unreadable: `larger than ${AUTH_USERS_FILE_MAX_BYTES} bytes` };
    }
    return { text: await handle.readFile("utf8") };
  } finally {
    await handle.close();
  }
}

/**
 * The roster the file holds. Never throws: a file that cannot be read, is too
 * large, is not JSON or is not a version 1 roster is `unreadable`, and each
 * record that fails `normalizeRecord` is counted in `refused` and left out.
 */
export async function loadAuthUsers(baseDir?: string): Promise<LoadedAuthUsers> {
  return await withLock(async () => {
    let read: { text: string } | { unreadable: string };
    try {
      read = await readRosterText(resolveAuthUsersPath(baseDir));
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
        return { status: "missing" };
      }
      return { status: "unreadable", reason: error instanceof Error ? error.message : String(error) };
    }
    if ("unreadable" in read) {
      return { status: "unreadable", reason: read.unreadable };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(read.text);
    } catch {
      return { status: "unreadable", reason: "not valid JSON" };
    }
    if (!isPlainObject(parsed) || parsed.version !== AUTH_USERS_FILE_VERSION || !Array.isArray(parsed.users)) {
      return { status: "unreadable", reason: `not a version ${AUTH_USERS_FILE_VERSION} user roster` };
    }
    const users: AuthUserRecord[] = [];
    let refused = 0;
    for (const entry of parsed.users as unknown[]) {
      const record = normalizeRecord(entry);
      if (record) {
        users.push(record);
      } else {
        refused += 1;
      }
    }
    return { status: "loaded", users, refused };
  });
}

/** Replace the file with this roster, atomically, mode 0600, under the family's lock. */
export async function saveAuthUsers(users: AuthUserRecord[], baseDir?: string): Promise<void> {
  const file: AuthUsersFile = { version: AUTH_USERS_FILE_VERSION, users };
  await withLock(async () => {
    await writeJsonAtomic(resolveAuthUsersPath(baseDir), file, { mode: 0o600 });
  });
}
