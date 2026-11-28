/**
 * Provider ACCOUNT IDENTITY: who is signed in behind an OAuth credential.
 *
 * Generic dispatcher over provider plugins' `fetchAccountIdentity` hooks:
 * collects the profile a provider exposes (email, plan, organisation), binds it
 * to the credential, writes the result into the canonical auth store, and lazily
 * backfills connections made before account capture existed.
 *
 * PATHS. Reads go through `getCanonicalAuthDir()` and never through the state
 * dir. On k8s `PLAYER_ONE_STATE_DIR=/data/state` while the credential lives under
 * HOME, so a state-dir read finds no token, collects no account, and every k8s
 * tenant shows providers with no plan -- invisibly, because on bare metal the
 * two coincide (2026-06-02). `resolveCanonicalAgentDir` below carries the rest.
 */

import crypto from "node:crypto";
import { resolvePlayerOneCanonicalAuthDir as getCanonicalAuthDir } from "../../canon/paths.js";
import {
  fetchProviderAccountIdentityWithPlugin,
  providerSupportsAccountIdentityWithPlugin,
} from "../../plugins/provider-runtime.runtime.js";
import { textFromUnknown } from "../../shared/unknown-text.js";
import { reconcileAuthProfileStoreReferences } from "./integrity.js";
import { loadAuthStore } from "./onboard-status.js";
import type { AccountProfile, OnboardStatus } from "./onboard-status.js";
import { resolveOAuthProfileCredential, upsertAuthProfileAccount } from "./profiles.js";
import { repairAuthProfileStoreReferences } from "./store.js";
import type {
  AuthProfileCredential as CoreAuthProfileCredential,
  AuthProfileStore as CoreAuthProfileStore,
} from "./types.js";

/**
 * The SINGLE-STORE canonical auth-profiles dir
 * (`$HOME/.1p/agents/default/agent`), HOME-relative regardless of
 * `PLAYER_ONE_STATE_DIR`. Wrapper over `getCanonicalAuthDir()`.
 */
function resolveCanonicalAgentDir(): string {
  return getCanonicalAuthDir();
}

export type Logger = {
  info: (message: string) => void;
  warn: (message: string) => void;
  error: (message: string) => void;
};

/** How long before a captured account profile is treated as stale. */
const ACCOUNT_PROFILE_MAX_AGE_MS = 6 * 60 * 60_000;
/** Minimum gap between refresh attempts for one profile. */
const ACCOUNT_PROFILE_REFRESH_COOLDOWN_MS = 5 * 60_000;
/** Minimum gap between backfill attempts for one profile, so a status read that
 *  cannot capture an account stays cheap instead of hitting the provider every
 *  time the UI polls. */
const ACCOUNT_BACKFILL_COOLDOWN_MS = 60_000;

/** Truncated sha256 of an access token -- identity-tracking only, never auth. */
function fingerprintToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex").slice(0, 16);
}

export function bindAccountToCredential(
  account: AccountProfile,
  credential: { access: string; expires: number }, // secret-scan-ok: runtime credential shape
): AccountProfile {
  account.tokenFingerprint = fingerprintToken(credential.access);
  account.credentialExpiresAt = credential.expires;
  return account;
}

/** Whether the provider's extension implements `fetchAccountIdentity`. */
export async function providerSupportsAccountIdentity(provider: string): Promise<boolean> {
  return await providerSupportsAccountIdentityWithPlugin({ provider });
}

export type CollectedAccountProfile = {
  account: AccountProfile;
  mergeExisting: boolean;
};

/** Dispatch to the provider plugin's `fetchAccountIdentity` hook, preserving merge semantics. */
export async function collectAccountProfileWithMeta(params: {
  provider: string;
  access?: string;
  idToken?: string;
}): Promise<CollectedAccountProfile | undefined> {
  const result = await fetchProviderAccountIdentityWithPlugin({
    provider: params.provider,
    context: {
      provider: params.provider,
      ...(params.access ? { access: params.access } : {}),
      ...(params.idToken ? { idToken: params.idToken } : {}), // secret-scan-ok: runtime variable, no literal
    },
  });
  if (!result?.account) {
    return undefined;
  }
  return {
    account: {
      ...result.account,
      provider: result.account.provider ?? params.provider,
      profileSource: result.account.profileSource ?? "oauth",
      fetchedAt: result.account.fetchedAt ?? Date.now(),
    },
    mergeExisting: result.mergeExisting === true,
  };
}

/** Dispatch to the provider plugin's `fetchAccountIdentity` hook. Best-effort everywhere. */
export async function collectAccountProfile(params: {
  provider: string;
  access?: string;
  idToken?: string;
}): Promise<AccountProfile | undefined> {
  return (await collectAccountProfileWithMeta(params))?.account;
}

/**
 * Write a parsed account profile into the canonical auth store, keyed by
 * profileId. Credential material is already vault-backed; this writes only
 * non-secret account display metadata beside the native reference.
 * The runtime owns the locked merge so id_token-only fields (e.g. the ChatGPT
 * org) survive later access-token refreshes without a whole-file race.
 */
export async function writeAccountProfile(
  profileId: string,
  account: AccountProfile,
  log: Logger,
  expectedOAuthCredential?: {
    access: string; // secret-scan-ok: in-process compare-and-set value
    expires: number;
  },
  options?: {
    replaceAccountMetadata?: boolean;
  },
): Promise<AccountProfile | undefined> {
  const replaceAccountMetadata = options?.replaceAccountMetadata ?? true;
  try {
    const store = await upsertAuthProfileAccount({
      profileId,
      account,
      ...(replaceAccountMetadata ? { replaceAccountMetadata: true } : {}),
      ...(expectedOAuthCredential !== undefined ? { expectedOAuthCredential } : {}),
      agentDir: getCanonicalAuthDir(),
    });
    if (!store) {
      log.warn(`Failed to write account profile for ${profileId}: auth profile unavailable or credential changed`);
      return undefined;
    }
    const merged = (store as { accounts?: Record<string, AccountProfile> }).accounts?.[profileId];
    if (!merged) {
      log.warn(`Failed to write account profile for ${profileId}: metadata was not persisted`);
      return undefined;
    }
    return merged;
  } catch (err) {
    log.warn(`Failed to write account profile for ${profileId}: ${textFromUnknown(err)}`);
    return undefined;
  }
}

/** Collect + persist account metadata for a freshly written OAuth credential. */
export async function collectAndStoreAccount(
  profileId: string,
  params: {
    provider: string;
    access?: string;
    idToken?: string;
    credentialExpiresAt?: number;
  },
  log: Logger,
): Promise<void> {
  accountBackfillAttempts().set(profileId, Date.now());
  try {
    const collected = await collectAccountProfileWithMeta(params);
    if (collected) {
      const { account, mergeExisting } = collected;
      if (params.access && params.credentialExpiresAt !== undefined) {
        bindAccountToCredential(account, {
          access: params.access,
          expires: params.credentialExpiresAt,
        });
      } else if (params.access) {
        account.tokenFingerprint = fingerprintToken(params.access);
      }
      await writeAccountProfile(
        profileId,
        account,
        log,
        params.access && params.credentialExpiresAt !== undefined
          ? { access: params.access, expires: params.credentialExpiresAt }
          : undefined,
        { replaceAccountMetadata: !mergeExisting },
      );
    } else {
      log.info(`No account profile resolved for ${profileId} (continuing)`);
    }
  } catch (err) {
    log.warn(`Account profile collection failed for ${profileId}: ${textFromUnknown(err)}`);
  }
}

/** Per-profile cooldown so a missing account doesn't refetch on every poll.
 *  Anchored on globalThis: Player One double-evaluates plugin exports, so a
 *  module-local map would exist once per module instance and the cooldown
 *  would not be shared between the tool path and the RPC path. */
export function accountBackfillAttempts(): Map<string, number> {
  const g = globalThis as Record<string, unknown>;
  if (!(g.__g1_accountBackfillAttempts instanceof Map)) {
    g.__g1_accountBackfillAttempts = new Map<string, number>();
  }
  return g.__g1_accountBackfillAttempts as Map<string, number>;
}

export type StoredOAuthProfile = CoreAuthProfileCredential & {
  type: "oauth";
  provider: string;
  expires: number;
};

export function asStoredOAuthProfile(credential: unknown): StoredOAuthProfile | undefined {
  if (!credential || typeof credential !== "object") {
    return undefined;
  }
  const candidate = credential as Record<string, unknown>;
  if (candidate.type !== "oauth" || typeof candidate.provider !== "string" || typeof candidate.expires !== "number") {
    return undefined;
  }
  return candidate as StoredOAuthProfile;
}

/**
 * Keep stored account identities in sync with the credentials on disk: fetch
 * the account for any OAuth provider whose identity is missing, incomplete, or
 * parsed from a credential that has since changed, or older than the bounded
 * freshness window. Mutates the passed status in place and persists successes
 * so later loads are instant. The public credential expiry detects vault
 * rotations without resolving secrets on every poll; actual refresh attempts
 * are cooldown-guarded per profile.
 */
export async function backfillAccountProfiles(stateDir: string, status: OnboardStatus, log: Logger): Promise<void> {
  // Read credentials from the CANONICAL store ($HOME/.1p), not the
  // state dir -- on k8s the state dir has no auth-profiles.json, so reading it
  // would find no token and the account would never backfill.
  let store = loadAuthStore(resolveCanonicalAgentDir());
  let needsReferenceRepair = false;
  try {
    needsReferenceRepair = reconcileAuthProfileStoreReferences(store as CoreAuthProfileStore);
  } catch {
    // The local read is deliberately permissive for status display. Let the
    // runtime's validated locked loader decide whether the file can be repaired.
    needsReferenceRepair = true;
  }
  if (needsReferenceRepair) {
    const repaired = await repairAuthProfileStoreReferences({
      agentDir: resolveCanonicalAgentDir(),
    });
    if (repaired === null) {
      log.warn("Failed to repair dangling auth-profile references: store unavailable");
    } else if (repaired) {
      store = loadAuthStore(resolveCanonicalAgentDir());
    }
  }

  const now = Date.now();

  const candidateProviders = status.providers.filter((p) => {
    if (p.source !== "profile" || p.type !== "oauth") {
      return false;
    }
    if (!p.account || !p.account.email || !p.account.details) {
      return true;
    }
    const cred = asStoredOAuthProfile(store.profiles[p.id]);
    if (!cred) {
      return false;
    }
    if (p.account.credentialExpiresAt !== cred.expires) {
      return true;
    }
    const inlineAccess = typeof cred?.access === "string" ? cred.access.trim() : "";
    if (inlineAccess && p.account.tokenFingerprint !== fingerprintToken(inlineAccess)) {
      return true;
    }
    return typeof p.account.fetchedAt !== "number" || now - p.account.fetchedAt >= ACCOUNT_PROFILE_MAX_AGE_MS;
  });
  if (candidateProviders.length === 0) {
    return;
  }

  const supportedCache = new Map<string, boolean>();
  const targets: Array<{ row: (typeof candidateProviders)[number]; provider: string }> = [];
  for (const p of candidateProviders) {
    const cred = asStoredOAuthProfile(store.profiles[p.id]);
    const effectiveProvider = cred?.provider?.trim() || p.provider;
    let supported = supportedCache.get(effectiveProvider);
    if (supported === undefined) {
      supported = await providerSupportsAccountIdentity(effectiveProvider);
      supportedCache.set(effectiveProvider, supported);
    }
    if (supported) {
      targets.push({ row: p, provider: effectiveProvider });
    }
  }
  if (targets.length === 0) {
    return;
  }

  const attempts = accountBackfillAttempts();

  await Promise.all(
    targets.map(async ({ row: p, provider: effectiveProvider }) => {
      const last = attempts.get(p.id);
      const hasCompleteAccount = Boolean(p.account?.email && p.account.details);
      const cooldown = hasCompleteAccount ? ACCOUNT_PROFILE_REFRESH_COOLDOWN_MS : ACCOUNT_BACKFILL_COOLDOWN_MS;
      if (last && now - last < cooldown) {
        return;
      }
      attempts.set(p.id, now);

      const cred = asStoredOAuthProfile(store.profiles[p.id]);
      if (!cred) {
        return;
      }

      let resolved: Awaited<ReturnType<typeof resolveOAuthProfileCredential>>;
      try {
        resolved = await resolveOAuthProfileCredential({ profileId: p.id, credential: cred });
      } catch (err) {
        log.warn(`Failed to resolve OAuth profile ${p.id} for account metadata: ${textFromUnknown(err)}`);
        return;
      }
      const collected = await collectAccountProfileWithMeta({
        provider: effectiveProvider,
        access: resolved.access,
      });
      if (collected) {
        bindAccountToCredential(collected.account, resolved);
        const persisted = await writeAccountProfile(
          p.id,
          collected.account,
          log,
          {
            access: resolved.access,
            expires: resolved.expires,
          },
          { replaceAccountMetadata: !collected.mergeExisting },
        );
        if (persisted) {
          p.account = persisted;
        }
      }
    }),
  );
}
