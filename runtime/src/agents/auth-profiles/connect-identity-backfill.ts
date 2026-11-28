/**
 * Connect-time identity backfill: when a sign-in lands, fill in the account
 * identity of sibling profiles that have none, so the allocator can tell whether
 * the incoming account is one it already holds.
 *
 * Deliberately narrow -- it targets only rows with NO accounts entry at all. A
 * stale or partial entry is left to the poll-driven self-heal in
 * `account-identity.ts`, which is CAS-guarded against rotation. The deferred
 * retry exists because a provider that is briefly unreachable at connect time
 * should not leave the row identity-less for a whole poll interval.
 */

import { resolvePlayerOneCanonicalAuthDir as getCanonicalAuthDir } from "../../canon/paths.js";
import { textFromUnknown } from "../../shared/unknown-text.js";
import {
  accountBackfillAttempts,
  asStoredOAuthProfile,
  bindAccountToCredential,
  collectAccountProfileWithMeta,
  collectAndStoreAccount,
  providerSupportsAccountIdentity,
  writeAccountProfile,
} from "./account-identity.js";
import type { Logger } from "./account-identity.js";
import { AuthProfileStore, loadAuthStore } from "./onboard-status.js";
import type { AccountProfile } from "./onboard-status.js";
import { resolveOAuthProfileCredential } from "./profiles.js";

/**
 * Connect-time identity backfill: resolve and persist the identity of any
 * existing profile of `provider` that has none recorded, so the profile-id
 * chooser can COMPARE identities instead of guessing. Only worth doing when the
 * incoming account is identifiable (comparison is impossible otherwise). A
 * failure is logged and left unproven -- the chooser then creates a new profile
 * rather than overwriting the existing credential. Returns true when at least
 * one identity was written (caller reloads the store).
 */
async function backfillIdentitiesForConnect(
  provider: string,
  incoming: AccountProfile | undefined,
  store: AuthProfileStore,
  log: Logger,
): Promise<boolean> {
  if (!(await providerSupportsAccountIdentity(provider))) {
    return false;
  }
  if (!incoming?.email && !incoming?.accountId && !incoming?.userId && !incoming?.accountUserId) {
    return false;
  }
  const accounts = store.accounts ?? {};
  const targets = Object.keys(store.profiles).filter((pid) => {
    const credProvider = (store.profiles[pid] as { provider?: string } | undefined)?.provider ?? pid.split(":")[0];
    return credProvider === provider && !accounts[pid];
  });
  if (targets.length === 0) {
    return false;
  }

  const attempts = accountBackfillAttempts();
  let wrote = false;
  for (const pid of targets) {
    // Record the attempt so the poll-driven backfill doesn't immediately re-fetch,
    // but never SKIP here on its cooldown: this one decides whether an existing
    // credential survives, so it always deserves a fresh attempt.
    attempts.set(pid, Date.now());
    const cred = asStoredOAuthProfile(store.profiles[pid]);
    if (!cred) {
      continue;
    }
    try {
      const resolved = await resolveOAuthProfileCredential({
        profileId: pid,
        credential: cred,
      });
      const collected = await collectAccountProfileWithMeta({
        provider,
        access: resolved.access,
      });
      if (collected) {
        bindAccountToCredential(collected.account, resolved);
        wrote =
          (await writeAccountProfile(
            pid,
            collected.account,
            log,
            {
              access: resolved.access,
              expires: resolved.expires,
            },
            { replaceAccountMetadata: !collected.mergeExisting },
          )) !== undefined || wrote;
      } else {
        log.warn(
          `Connect-time identity backfill resolved no account for ${pid}; leaving it unproven (the connect will get a new profile instead of overwriting it)`,
        );
      }
    } catch (err) {
      log.warn(
        `Connect-time identity backfill failed for ${pid}: ${textFromUnknown(err)} -- leaving it unproven (the connect will get a new profile instead of overwriting it)`,
      );
    }
  }
  return wrote;
}

/** Backfill legacy identity-less profiles before the runtime allocates a slot. */
export async function backfillIdentitiesForOAuthConnect(
  provider: string,
  account: AccountProfile | undefined,
  log: Logger,
): Promise<void> {
  try {
    const store = loadAuthStore(getCanonicalAuthDir());
    await backfillIdentitiesForConnect(provider, account, store, log);
  } catch (err) {
    log.warn(`OAuth identity backfill failed for ${provider}; continuing safely: ${textFromUnknown(err)}`);
  }
}

const CONNECT_ACCOUNT_BACKFILL_RETRY_MS = 30_000;

/**
 * A connect that could not resolve who signed in leaves the profile
 * identity-less, which is dangerous: a later connect cannot prove it is the
 * same account and will spawn a new profile instead of re-authing this one
 * (see chooseOAuthProfileId). Warn loudly and retry once shortly after the
 * connect (the token is fresh for hours); the poll-driven
 * backfillAccountProfiles keeps retrying after that.
 */
export function scheduleConnectAccountBackfill(
  profileId: string,
  params: {
    provider: string;
    access?: string;
    idToken?: string;
    credentialExpiresAt?: number;
  },
  log: Logger,
): void {
  log.warn(
    `No account identity resolved for ${profileId} at connect; retrying in ${
      CONNECT_ACCOUNT_BACKFILL_RETRY_MS / 1000
    }s so the profile does not stay identity-less`,
  );
  const timer = setTimeout(() => {
    void collectAndStoreAccount(profileId, params, log);
  }, CONNECT_ACCOUNT_BACKFILL_RETRY_MS);
  timer.unref?.();
}
