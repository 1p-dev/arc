import { readCodexCliCredentialsCached, readMiniMaxCliCredentialsCached } from "../cli-credentials.js";
import {
  credentialAccountIdentity,
  provenDifferentAccount,
  isRouterOwnedProfile,
  sameKnownAccount,
  storedAccountIdentityForProfile,
} from "./accounts.js";
import { EXTERNAL_CLI_SYNC_TTL_MS, MINIMAX_CLI_PROFILE_ID, log } from "./constants.js";
import type { AuthProfileStore, OAuthCredential } from "./types.js";

const OPENAI_CODEX_DEFAULT_PROFILE_ID = "openai-codex:default";

type ExternalCliSyncOptions = {
  log?: boolean;
  /** Injection seam for tests; each defaults to the real cached CLI reader. */
  readers?: {
    codex?: () => OAuthCredential | null;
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

// Canon fact 4: the identity projection and the known-account posture are
// owned by canon/profile-identity.ts (imported via the accounts barrel).

/** Sync external CLI credentials into the store for a given provider. */
function syncExternalCliCredentialsForProvider(
  store: AuthProfileStore,
  profileId: string,
  provider: string,
  readCredentials: () => OAuthCredential | null,
  options: ExternalCliSyncOptions,
): boolean {
  const existing = store.profiles[profileId];
  // A router's account is never replaced by the host CLI's login (T-1206).
  if (isRouterOwnedProfile(store, profileId)) {
    return false;
  }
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
    if (!provenDifferentAccount(tombstone, credentialAccountIdentity(creds))) {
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
    const incoming = credentialAccountIdentity(creds);
    if (occupant && provenDifferentAccount(occupant, incoming)) {
      if (options.log !== false) {
        log.warn(`skipping external cli sync for ${provider}: ${profileId} holds a different account's credential`);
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

export type ExternalCliSyncSource = {
  /** Key in `ExternalCliSyncOptions.readers` (for test injection). */
  readerKey?: "codex" | "minimax";
  profileId: string;
  provider: string;
  readCredentials: () => OAuthCredential | null;
};

let externalCliSyncSources: ExternalCliSyncSource[] | undefined;

function getExternalCliSyncSources(): ExternalCliSyncSource[] {
  // Initialise lazily so importing this module does not evaluate `./constants.js`
  // exports at module-load time (tests such as provider-refresh.test.ts partially
  // mock `./constants.js` with `{ log }` only).
  externalCliSyncSources ??= [
    {
      readerKey: "minimax",
      profileId: MINIMAX_CLI_PROFILE_ID,
      provider: "minimax-portal",
      readCredentials: () => readMiniMaxCliCredentialsCached({ ttlMs: EXTERNAL_CLI_SYNC_TTL_MS }),
    },
    {
      readerKey: "codex",
      profileId: OPENAI_CODEX_DEFAULT_PROFILE_ID,
      provider: "openai-codex",
      readCredentials: () => readCodexCliCredentialsCached({ ttlMs: EXTERNAL_CLI_SYNC_TTL_MS }),
    },
  ];
  return externalCliSyncSources;
}

/** Register an external CLI credential sync source (e.g. from a provider extension). */
export function registerExternalCliSyncSource(source: ExternalCliSyncSource): void {
  const sources = getExternalCliSyncSources();
  const existingIndex = sources.findIndex(
    (entry) => entry.profileId === source.profileId && entry.provider === source.provider,
  );
  if (existingIndex >= 0) {
    sources[existingIndex] = source;
  } else {
    sources.push(source);
  }
}

/**
 * Sync OAuth credentials from registered external CLI sources into the store.
 *
 * Returns true if any credentials were updated.
 */
export function syncExternalCliCredentials(store: AuthProfileStore, options: ExternalCliSyncOptions = {}): boolean {
  let mutated = false;

  for (const source of getExternalCliSyncSources()) {
    const reader = (source.readerKey ? options.readers?.[source.readerKey] : undefined) ?? source.readCredentials;
    if (syncExternalCliCredentialsForProvider(store, source.profileId, source.provider, reader, options)) {
      mutated = true;
    }
  }

  return mutated;
}
