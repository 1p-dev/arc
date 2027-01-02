import path from "node:path";
import {
  readPlatformSessionTokensBatchFromVault,
  syncPlatformSessionTokensWithVault,
  type PlatformSessionVaultEntry,
  type PlatformSessionVaultOptions,
} from "../vault/platform-sign-in-custody.js";
import type { VaultRef } from "../vault/types.js";
import { createAsyncLock, readJsonFile, resolvePairingPaths, writeJsonAtomic } from "./pairing-files.js";

/**
 * The platform half of a browser session signed in through Player One.
 *
 * `auth-sessions.ts` keeps every session as a digest and nothing else, and that
 * guarantee is kept untouched here: this is a second file, keyed by the same
 * session digest, holding the non-secret session metadata (`user`,
 * `accessTokenExpiresAtMs`, `confirmedAtMs`, `refusedAtMs`) and a native
 * `VaultRef` (`tokenVaultRef`) pointing to the per-session encrypted Vault item
 * that holds the rolling refresh token and ID token.
 *
 * On upgrade from an earlier format that stored plaintext tokens in this file,
 * `loadPlatformSessions` reads them once and marks `migratedLegacy = true` so
 * boot immediately moves them into Vault custody and rewrites this file with
 * references only, keeping active browser sessions signed in across the move.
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

/** The non-secret metadata persisted in `devices/platform-sessions.json` beside a Vault ref. */
export type PersistedPlatformSessionState = {
  tokenVaultRef: VaultRef;
  accessTokenExpiresAtMs: number;
  confirmedAtMs: number;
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

export type PersistedPlatformSessionRecord = {
  user: PlatformSessionUser;
  platform: PersistedPlatformSessionState;
};

/** Session digest -> the platform half of that session (in-memory resolved form). */
export type PlatformSessionStateFile = Record<string, PlatformSessionRecord>;

/** Session digest -> the persisted non-secret index entry pointing to Vault custody. */
export type PersistedPlatformSessionStateFile = Record<string, PersistedPlatformSessionRecord>;

export type LoadedPlatformSessions = {
  sessions: PlatformSessionStateFile;
  /** True when the file held records this load refused as malformed or unresolvable in Vault. */
  dropped: boolean;
  /** True when the file held legacy plaintext token records to be rewritten to Vault custody. */
  migratedLegacy: boolean;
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

function normalizeVaultRef(value: unknown): VaultRef | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const ref = value as Partial<VaultRef>;
  const id = nonEmptyString(ref.id)?.trim();
  if (ref.source !== "vault" || ref.provider !== "player-one" || !id) {
    return null;
  }
  return { source: "vault", provider: "player-one", id };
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

type ParsedEntry =
  | {
      kind: "vault";
      digest: string;
      user: PlatformSessionUser;
      ref: VaultRef;
      accessTokenExpiresAtMs: number;
      confirmedAtMs: number;
      refusedAtMs: number | null;
      hadInlineTokens: boolean;
    }
  | {
      kind: "legacy";
      digest: string;
      record: PlatformSessionRecord;
    };

function parseRawEntry(digest: string, entry: unknown): ParsedEntry | null {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return null;
  }
  const record = entry as { user?: unknown; platform?: unknown };
  const user = normalizeUser(record.user);
  if (!user || !record.platform || typeof record.platform !== "object" || Array.isArray(record.platform)) {
    return null;
  }
  const platform = record.platform as Partial<PlatformSessionState & PersistedPlatformSessionState>;
  // No confirmation time means no session: the validity rule counts from it,
  // and a record that cannot say when it was last confirmed would otherwise be
  // given an hour nobody granted.
  if (!isFiniteNumber(platform.confirmedAtMs) || !isFiniteNumber(platform.accessTokenExpiresAtMs)) {
    return null;
  }
  const refusedAtMs = isFiniteNumber(platform.refusedAtMs) ? platform.refusedAtMs : null;
  const tokenVaultRef = normalizeVaultRef(platform.tokenVaultRef);
  if (tokenVaultRef) {
    const hadInlineTokens = typeof platform.refreshToken === "string" || typeof platform.idToken === "string";
    return {
      kind: "vault",
      digest,
      user,
      ref: tokenVaultRef,
      accessTokenExpiresAtMs: platform.accessTokenExpiresAtMs,
      confirmedAtMs: platform.confirmedAtMs,
      refusedAtMs,
      hadInlineTokens,
    };
  }
  // Upgrade compatibility: accept legacy plaintext token records once so boot
  // migrates them into Vault custody without signing active users out.
  const idToken = nonEmptyString(platform.idToken); // secret-scan-ok: validates the legacy stored field
  if (!idToken) {
    return null;
  }
  const refreshToken = nonEmptyString(platform.refreshToken); // secret-scan-ok: validates the legacy stored field
  return {
    kind: "legacy",
    digest,
    record: {
      user,
      platform: {
        refreshToken, // secret-scan-ok: legacy platform credential read once for vault migration
        idToken, // secret-scan-ok: legacy platform credential read once for vault migration
        accessTokenExpiresAtMs: platform.accessTokenExpiresAtMs,
        confirmedAtMs: platform.confirmedAtMs,
        refusedAtMs,
      },
    },
  };
}

/**
 * Every platform record the file holds in a readable shape, resolving each
 * session's refresh and ID tokens from Vault custody. Expiry is the auth
 * service's rule, applied once it has matched each record to its session; a
 * record with no session behind it is dropped there too.
 */
export async function loadPlatformSessions(
  baseDir?: string,
  options?: Omit<PlatformSessionVaultOptions, "baseDir">,
): Promise<LoadedPlatformSessions> {
  return await withLock(async () => {
    const raw = (await readJsonFile<Record<string, unknown>>(resolvePlatformSessionsPath(baseDir))) ?? {};
    const sessions: PlatformSessionStateFile = {};
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { sessions, dropped: false, migratedLegacy: false };
    }
    let dropped = false;
    let migratedLegacy = false;
    const vaultEntries: Array<Extract<ParsedEntry, { kind: "vault" }>> = [];

    for (const [digest, entry] of Object.entries(raw)) {
      const parsed = parseRawEntry(digest, entry);
      if (!parsed) {
        dropped = true;
        continue;
      }
      if (parsed.kind === "legacy") {
        migratedLegacy = true;
        sessions[digest] = parsed.record;
      } else {
        if (parsed.hadInlineTokens) {
          migratedLegacy = true;
        }
        vaultEntries.push(parsed);
      }
    }

    if (vaultEntries.length > 0) {
      const resolvedTokens = await readPlatformSessionTokensBatchFromVault(
        vaultEntries.map((entry) => ({ digest: entry.digest, ref: entry.ref })),
        { ...options, baseDir },
      );
      for (const entry of vaultEntries) {
        const tokens = resolvedTokens[entry.digest]; // secret-scan-ok: resolved platform credentials
        if (!tokens) {
          dropped = true;
          continue;
        }
        sessions[entry.digest] = {
          user: entry.user,
          platform: {
            refreshToken: tokens.refreshToken, // secret-scan-ok: resolved platform credential
            idToken: tokens.idToken, // secret-scan-ok: resolved platform credential
            accessTokenExpiresAtMs: entry.accessTokenExpiresAtMs,
            confirmedAtMs: entry.confirmedAtMs,
            refusedAtMs: entry.refusedAtMs,
          },
        };
      }
    }

    return { sessions, dropped, migratedLegacy };
  });
}

/**
 * Store each live session's refresh and ID tokens in Vault custody and replace
 * `devices/platform-sessions.json` atomically (mode 0600) with non-secret
 * metadata and Vault references only. Obsolete session items are removed from
 * Vault after the index file is updated.
 */
export async function savePlatformSessions(
  sessions: PlatformSessionStateFile,
  baseDir?: string,
  options?: Omit<PlatformSessionVaultOptions, "baseDir">,
): Promise<void> {
  await withLock(async () => {
    const entries: PlatformSessionVaultEntry[] = Object.entries(sessions).map(([digest, record]) => ({
      digest,
      refreshToken: record.platform.refreshToken, // secret-scan-ok: persisted into encrypted vault
      idToken: record.platform.idToken, // secret-scan-ok: persisted into encrypted vault
    }));
    await syncPlatformSessionTokensWithVault(
      entries,
      async (refs) => {
        const persisted: PersistedPlatformSessionStateFile = {};
        for (const [digest, record] of Object.entries(sessions)) {
          const tokenVaultRef = refs[digest];
          if (!tokenVaultRef) {
            throw new Error(`Missing Vault reference for platform session ${digest}`);
          }
          persisted[digest] = {
            user: record.user,
            platform: {
              tokenVaultRef,
              accessTokenExpiresAtMs: record.platform.accessTokenExpiresAtMs,
              confirmedAtMs: record.platform.confirmedAtMs,
              refusedAtMs: record.platform.refusedAtMs,
            },
          };
        }
        await writeJsonAtomic(resolvePlatformSessionsPath(baseDir), persisted, { mode: 0o600 });
      },
      { ...options, baseDir },
    );
  });
}
