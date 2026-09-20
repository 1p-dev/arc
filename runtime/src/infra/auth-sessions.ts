import { createHash } from "node:crypto";
import path from "node:path";
import { createAsyncLock, readJsonFile, resolvePairingPaths, writeJsonAtomic } from "./pairing-files.js";

/**
 * The browser sessions `/api/auth/login` hands out, kept across a restart.
 *
 * The auth service held its session tokens in a process map, so every deploy
 * signed every browser out. The page did not notice, because the live gateway
 * connection runs on a per-device token of its own: it went on looking signed
 * in until something asked the auth API and was answered 401. That is what the
 * `/connect-device` approval page hit -- a person who was signed in, refused.
 *
 * This is the durable half. The service keeps the authority in memory, because
 * the gateway reads a session synchronously (`getUserByDeviceId` answers inside
 * synchronous code), and mirrors it here after every change.
 *
 * Only the SHA-256 digest of a token is ever written, the way the companion
 * renewal keys and the scoped API keys are stored (`companion-keys.ts`,
 * `gateway/api-keys-store.ts`), so whoever reads the file holds no session: a
 * digest cannot be presented, and 32 random bytes cannot be guessed back out of
 * one. That is the strictest precedent in this store family and it costs
 * nothing here, because the service only ever looks a token up -- it never has
 * to hand one back.
 *
 * The records live in the same `devices/` folder, under the same atomic writes
 * and the same async lock, as the pairing records, the bootstrap tokens, the
 * device codes and the renewal keys, so one instance reset takes all of them.
 */

export type AuthSessionRecord = {
  /** The user the session belongs to. The roster at load decides if it stands. */
  userId: string;
  /** The browser device this session is bound to, or null for a bare token. */
  deviceId: string | null;
  /**
   * Absolute expiry, not an issue time plus a lifetime: the lifetime is a
   * per-service option, so a record has to carry the expiry it was issued with
   * rather than have a later process recompute one it never agreed to.
   */
  expiresAtMs: number;
};

/** Digest of the token -> what it names. The token itself is never a value here. */
export type AuthSessionStateFile = Record<string, AuthSessionRecord>;

export type LoadedAuthSessions = {
  sessions: AuthSessionStateFile;
  /** True when the file held records this load refused: expired, or malformed. */
  dropped: boolean;
};

const withLock = createAsyncLock();

export function resolveAuthSessionsPath(baseDir?: string): string {
  return path.join(resolvePairingPaths(baseDir, "devices").dir, "auth-sessions.json");
}

/** base64url of the SHA-256 digest: the only form of a session token that reaches disk. */
export function hashSessionToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("base64url");
}

function normalizeDeviceId(deviceId: unknown): string | null {
  if (typeof deviceId !== "string") {
    return null;
  }
  const trimmed = deviceId.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeRecord(entry: unknown): AuthSessionRecord | null {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return null;
  }
  const record = entry as Partial<AuthSessionRecord>;
  if (typeof record.userId !== "string" || record.userId.trim().length === 0) {
    return null;
  }
  // No expiry means no session. A record whose lifetime cannot be read is not
  // given one here, because the default would be an hour of access nobody
  // granted.
  if (typeof record.expiresAtMs !== "number" || !Number.isFinite(record.expiresAtMs)) {
    return null;
  }
  return {
    userId: record.userId.trim(),
    deviceId: normalizeDeviceId(record.deviceId),
    expiresAtMs: record.expiresAtMs,
  };
}

/**
 * Every session the file still stands behind at `nowMs`.
 *
 * Expiry is applied here rather than trusted to the reader: a record past its
 * time never reaches the service's maps, so a stopped gateway cannot be used to
 * park a session and thaw it later.
 */
export async function loadAuthSessions(baseDir: string | undefined, nowMs: number): Promise<LoadedAuthSessions> {
  // Under the same lock as the writes, so a boot that follows a write reads the
  // state that write left rather than racing it.
  return await withLock(async () => {
    const raw = (await readJsonFile<AuthSessionStateFile>(resolveAuthSessionsPath(baseDir))) ?? {};
    const sessions: AuthSessionStateFile = {};
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { sessions, dropped: false };
    }
    let dropped = false;
    for (const [digest, entry] of Object.entries(raw)) {
      const record = normalizeRecord(entry);
      if (!record || nowMs > record.expiresAtMs) {
        dropped = true;
        continue;
      }
      sessions[digest] = record;
    }
    return { sessions, dropped };
  });
}

/** Replace the file with this state, atomically and under the family's lock. */
export async function saveAuthSessions(sessions: AuthSessionStateFile, baseDir?: string): Promise<void> {
  await withLock(async () => {
    await writeJsonAtomic(resolveAuthSessionsPath(baseDir), sessions);
  });
}
