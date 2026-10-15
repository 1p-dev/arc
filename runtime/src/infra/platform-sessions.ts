import path from "node:path";
import { createAsyncLock, readJsonFile, resolvePairingPaths, writeJsonAtomic } from "./pairing-files.js";

/**
 * The platform half of a browser session signed in through Player One.
 *
 * `auth-sessions.ts` keeps every session as a digest and nothing else, and that
 * guarantee is kept untouched here: this is a second file, keyed by the same
 * session digest, holding what the auth service needs to keep a platform-backed
 * session alive and to end it properly. That is the rolling refresh token the
 * refresh loop presents every few minutes, the ID token sign-out hands the auth
 * server as `id_token_hint`, when the access token lapses, when the platform
 * last confirmed the session, and when it refused to. A record also carries the
 * user it belongs to, because a platform user has no seed-user equivalent that
 * is rebuilt from the environment at boot: the roster entry is rebuilt from
 * this record instead, so a restart does not refuse the session the way it once
 * refused every non-seed user's (commit 68d7913 fixed that for the seed user).
 *
 * This file holds live platform refresh tokens, which is why it is separate
 * from the digest-only mirror, why it is written with mode 0600, why it is a
 * secret path for backups and why the agent file tools cannot reach it. Vault
 * custody is a later layer.
 */

/** What the platform handed over for one session. */
export type PlatformSessionTokens = {
  /**
   * The rolling refresh token, or null when the platform issued none. A
   * session without one cannot be confirmed again and ends within the hour.
   */
  refreshToken: string | null;
  /** The ID token, kept whole for the end-session request at sign-out. */
  idToken: string;
  /** When the platform access token lapses; the refresh loop runs ahead of it. */
  accessTokenExpiresAtMs: number;
};

export type PlatformSessionState = PlatformSessionTokens & {
  /** When the platform last confirmed the session: at completion, then at every successful refresh. */
  confirmedAtMs: number;
  /** When the platform refused a refresh, or null. A refused session is not refreshed again. */
  refusedAtMs: number | null;
};

/** The roster entry a platform-backed session rebuilds at boot. */
export type PlatformSessionUser = {
  id: string;
  username: string;
  role: string;
  createdAt: string;
};

export type PlatformSessionRecord = {
  user: PlatformSessionUser;
  platform: PlatformSessionState;
};

/** Session digest -> the platform half of that session. */
export type PlatformSessionStateFile = Record<string, PlatformSessionRecord>;

export type LoadedPlatformSessions = {
  sessions: PlatformSessionStateFile;
  /** True when the file held records this load refused as malformed. */
  dropped: boolean;
};

/** What a refresh grant yielded. A missing token keeps the one the session already holds. */
export type PlatformRefreshedTokens = {
  refreshToken: string | null;
  idToken: string | null;
  accessTokenExpiresAtMs: number;
};

/**
 * The outcome of one refresh grant, as the auth service's refresh loop reads
 * it. `refused` is the platform's own answer (`invalid_grant`, `access_denied`)
 * and ends the session within the hour; anything else is an outage, left alone
 * and retried next tick.
 */
export type PlatformRefreshOutcome =
  | { ok: true; tokens: PlatformRefreshedTokens } // secret-scan-ok: type only
  | { ok: false; refused: true; code: string }
  | { ok: false; refused: false; message: string };

const withLock = createAsyncLock();

export function resolvePlatformSessionsPath(baseDir?: string): string {
  return path.join(resolvePairingPaths(baseDir, "devices").dir, "platform-sessions.json");
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function normalizeUser(entry: unknown): PlatformSessionUser | null {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return null;
  }
  const user = entry as Partial<PlatformSessionUser>;
  const id = nonEmptyString(user.id)?.trim();
  const username = nonEmptyString(user.username);
  const role = nonEmptyString(user.role);
  if (!id || !username || !role) {
    return null;
  }
  return {
    id,
    username,
    role,
    createdAt: typeof user.createdAt === "string" ? user.createdAt : new Date(0).toISOString(),
  };
}

function normalizePlatform(entry: unknown): PlatformSessionState | null {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return null;
  }
  const platform = entry as Partial<PlatformSessionState>;
  const idToken = nonEmptyString(platform.idToken); // secret-scan-ok: validates the stored field, holds no value of its own
  if (!idToken) {
    return null;
  }
  // No confirmation time means no session: the validity rule counts from it,
  // and a record that cannot say when it was last confirmed would otherwise be
  // given an hour nobody granted.
  if (!isFiniteNumber(platform.confirmedAtMs) || !isFiniteNumber(platform.accessTokenExpiresAtMs)) {
    return null;
  }
  const refreshToken = nonEmptyString(platform.refreshToken); // secret-scan-ok: validates the stored field, holds no value of its own
  return {
    refreshToken, // secret-scan-ok: stored platform credential, read back for the refresh loop
    idToken, // secret-scan-ok: stored platform credential, read back for sign-out
    accessTokenExpiresAtMs: platform.accessTokenExpiresAtMs,
    confirmedAtMs: platform.confirmedAtMs,
    refusedAtMs: isFiniteNumber(platform.refusedAtMs) ? platform.refusedAtMs : null,
  };
}

function normalizeRecord(entry: unknown): PlatformSessionRecord | null {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return null;
  }
  const record = entry as Partial<PlatformSessionRecord>;
  const user = normalizeUser(record.user);
  const platform = normalizePlatform(record.platform);
  return user && platform ? { user, platform } : null;
}

/**
 * Every platform record the file holds in a readable shape. Expiry is the auth
 * service's rule, applied once it has matched each record to its session; a
 * record with no session behind it is dropped there too.
 */
export async function loadPlatformSessions(baseDir?: string): Promise<LoadedPlatformSessions> {
  return await withLock(async () => {
    const raw = (await readJsonFile<PlatformSessionStateFile>(resolvePlatformSessionsPath(baseDir))) ?? {};
    const sessions: PlatformSessionStateFile = {};
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { sessions, dropped: false };
    }
    let dropped = false;
    for (const [digest, entry] of Object.entries(raw)) {
      const record = normalizeRecord(entry);
      if (!record) {
        dropped = true;
        continue;
      }
      sessions[digest] = record;
    }
    return { sessions, dropped };
  });
}

/** Replace the file with this state, atomically, mode 0600, under the family's lock. */
export async function savePlatformSessions(sessions: PlatformSessionStateFile, baseDir?: string): Promise<void> {
  await withLock(async () => {
    await writeJsonAtomic(resolvePlatformSessionsPath(baseDir), sessions, { mode: 0o600 });
  });
}
