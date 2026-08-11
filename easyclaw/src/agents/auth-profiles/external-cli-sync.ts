import {
  readCodexCliCredentialsCached,
  readQwenCliCredentialsCached,
  readMiniMaxCliCredentialsCached,
} from "../cli-credentials.js";
import {
  provenDifferentAccount,
  type StoredAccountIdentity,
  storedAccountIdentityForProfile,
} from "./accounts.js";
import {
  EXTERNAL_CLI_SYNC_TTL_MS,
  QWEN_CLI_PROFILE_ID,
  MINIMAX_CLI_PROFILE_ID,
  log,
} from "./constants.js";
import type { AuthProfileStore, OAuthCredential } from "./types.js";

const OPENAI_CODEX_DEFAULT_PROFILE_ID = "openai-codex:default";

type ExternalCliSyncOptions = {
  log?: boolean;
  /** Injection seam for tests; each defaults to the real cached CLI reader. */
  readers?: {
    codex?: () => OAuthCredential | null;
    qwen?: () => OAuthCredential | null;
    minimax?: () => OAuthCredential | null;
  };
};

function shallowEqualOAuthCredentials(a: OAuthCredential | undefined, b: OAuthCredential): boolean {
  if (!a) {
    return false;
  }
  if (a.type !== "oauth") {
    return false;
  }
  return (
    a.provider === b.provider &&
    a.access === b.access &&
    a.refresh === b.refresh &&
    a.expires === b.expires &&
    a.email === b.email &&
    a.enterpriseUrl === b.enterpriseUrl &&
    a.projectId === b.projectId &&
    a.accountId === b.accountId &&
    a.userId === b.userId &&
    a.accountUserId === b.accountUserId
  );
}

function credentialIdentity(cred: OAuthCredential): StoredAccountIdentity {
  const rawAccountId = (cred as { accountId?: unknown }).accountId;
  const accountId = typeof rawAccountId === "string" ? rawAccountId : undefined;
  const rawUserId = (cred as { userId?: unknown }).userId;
  const userId = typeof rawUserId === "string" ? rawUserId : undefined;
  const rawAccountUserId = (cred as { accountUserId?: unknown }).accountUserId;
  const accountUserId = typeof rawAccountUserId === "string" ? rawAccountUserId : undefined;
  return {
    ...(cred.email ? { email: cred.email } : {}),
    ...(accountId ? { accountId } : {}),
    ...(userId ? { userId } : {}),
    ...(accountUserId ? { accountUserId } : {}),
  };
}

function sameKnownAccount(a: StoredAccountIdentity, b: StoredAccountIdentity): boolean {
  const hasComparableIdentity = Boolean(
    (a.accountId && b.accountId) ||
    (a.accountUserId && b.accountUserId) ||
    (a.userId && b.userId) ||
    (a.email && b.email),
  );
  return hasComparableIdentity && !provenDifferentAccount(a, b);
}

/** Sync external CLI credentials into the store for a given provider. */
function syncExternalCliCredentialsForProvider(
  store: AuthProfileStore,
  profileId: string,
  provider: string,
  readCredentials: () => OAuthCredential | null,
  options: ExternalCliSyncOptions,
): boolean {
  const existing = store.profiles[profileId];
  const creds = readCredentials();
  if (!creds) {
    return false;
  }

  // An operator's explicit removal must stick: do not resurrect the removed
  // credential from the host CLI's login. Only a PROVABLY different account
  // logging into the CLI lifts the tombstone and resumes syncing (a deliberate
  // reconnect clears it in the upsert path).
  const tombstone = store.externalCliRemoved?.[profileId];
  let tombstoneCleared = false;
  if (tombstone) {
    if (!provenDifferentAccount(tombstone, credentialIdentity(creds))) {
      return false;
    }
    delete store.externalCliRemoved?.[profileId];
    tombstoneCleared = true;
  }

  const existingOAuth = existing?.type === "oauth" ? existing : undefined;
  // Once the vault owns this profile, an external CLI remains an optional
  // source/projection. Never copy its plaintext tokens back into auth-profiles.
  if (existingOAuth?.oauthRef?.source === "vault") {
    return tombstoneCleared;
  }
  if (shallowEqualOAuthCredentials(existingOAuth, creds)) {
    return tombstoneCleared;
  }

  // Never replace a DIFFERENT account's credential occupying this slot (e.g. a
  // UI-connected account that was assigned the default profile id): that
  // destroys the operator's stored login. The CLI credential stays unsynced
  // until the operator removes or moves the occupying account.
  if (existingOAuth) {
    const occupant = storedAccountIdentityForProfile(store, profileId);
    const incoming = credentialIdentity(creds);
    if (occupant && provenDifferentAccount(occupant, incoming)) {
      if (options.log !== false) {
        log.warn(
          `skipping external cli sync for ${provider}: ${profileId} holds a different account's credential`,
        );
      }
      return tombstoneCleared;
    }
    // A cached CLI read can lag a just-rotated canonical credential for up to
    // 15 minutes. For the same known account, canonical freshness is monotonic:
    // never replace it with a credential carrying an older expiry.
    if (occupant && sameKnownAccount(occupant, incoming) && creds.expires < existingOAuth.expires) {
      return tombstoneCleared;
    }
  }

  store.profiles[profileId] = creds;
  if (options.log !== false) {
    log.info(`synced ${provider} credentials from external cli`, {
      profileId,
      expires: new Date(creds.expires).toISOString(),
    });
  }
  return true;
}

/**
 * Sync OAuth credentials from external CLI tools (Qwen Code CLI, MiniMax CLI, Codex CLI)
 * into the store.
 *
 * Returns true if any credentials were updated.
 */
export function syncExternalCliCredentials(
  store: AuthProfileStore,
  options: ExternalCliSyncOptions = {},
): boolean {
  let mutated = false;

  if (
    syncExternalCliCredentialsForProvider(
      store,
      QWEN_CLI_PROFILE_ID,
      "qwen-portal",
      options.readers?.qwen ??
        (() => readQwenCliCredentialsCached({ ttlMs: EXTERNAL_CLI_SYNC_TTL_MS })),
      options,
    )
  ) {
    mutated = true;
  }
  if (
    syncExternalCliCredentialsForProvider(
      store,
      MINIMAX_CLI_PROFILE_ID,
      "minimax-portal",
      options.readers?.minimax ??
        (() => readMiniMaxCliCredentialsCached({ ttlMs: EXTERNAL_CLI_SYNC_TTL_MS })),
      options,
    )
  ) {
    mutated = true;
  }
  if (
    syncExternalCliCredentialsForProvider(
      store,
      OPENAI_CODEX_DEFAULT_PROFILE_ID,
      "openai-codex",
      options.readers?.codex ??
        (() => readCodexCliCredentialsCached({ ttlMs: EXTERNAL_CLI_SYNC_TTL_MS })),
      options,
    )
  ) {
    mutated = true;
  }

  return mutated;
}
