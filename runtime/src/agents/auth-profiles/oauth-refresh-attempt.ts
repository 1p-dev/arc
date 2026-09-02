import { randomUUID } from "node:crypto";
import { resolveOAuthCredential } from "../../vault/oauth-credentials.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import {
  computeOAuthRefreshInFlightState,
  hashOAuthRefreshCredential,
} from "./oauth-refresh-failure.js";
import type {
  AuthProfileStore,
  OAuthCredential,
  RemovedProfileTombstone,
  ResolvedOAuthCredential,
} from "./types.js";

export type OAuthRefreshAttempt = {
  attemptId: string;
  credentialHash: string;
  credential: ResolvedOAuthCredential; // secret-scan-ok: runtime-only provider input
  tombstoneAuthority: string | undefined;
};

export type OAuthRefreshAttemptAuthority =
  | {
      status: "owned";
      credential: ResolvedOAuthCredential; // secret-scan-ok: runtime-only CAS value
      storedCredential: OAuthCredential; // secret-scan-ok: public store shape
    }
  | {
      status: "superseded";
      reason:
        | "credential_changed"
        | "operator_removed"
        | "profile_changed"
        | "refresh_attempt_replaced";
    }
  | { status: "credential_unavailable"; error: unknown };

function tombstoneAuthority(tombstone: RemovedProfileTombstone | undefined): string | undefined {
  if (!tombstone) {
    return undefined;
  }
  return JSON.stringify([
    tombstone.accountId ?? null,
    tombstone.userId ?? null,
    tombstone.accountUserId ?? null,
    tombstone.email ?? null,
    tombstone.removedAt,
  ]);
}

/** Install the durable ownership marker that must be saved before provider I/O. */
export function beginOAuthRefreshAttempt(params: {
  store: AuthProfileStore;
  profileId: string;
  credential: ResolvedOAuthCredential; // secret-scan-ok: runtime-only provider input
  now: number;
}): OAuthRefreshAttempt {
  const credentialHash = hashOAuthRefreshCredential(params.credential);
  const previousFailure = params.store.usageStats?.[params.profileId]?.oauthRefreshFailure;
  const attemptId = randomUUID();
  const existingStats = params.store.usageStats?.[params.profileId];
  params.store.usageStats = params.store.usageStats ?? {};
  params.store.usageStats[params.profileId] = {
    ...existingStats,
    oauthRefreshFailure: computeOAuthRefreshInFlightState({
      existing: previousFailure,
      credentialHash,
      attemptId,
      now: params.now,
    }),
  };
  return {
    attemptId,
    credentialHash,
    credential: params.credential, // secret-scan-ok: runtime credential object
    tombstoneAuthority: tombstoneAuthority(params.store.externalCliRemoved?.[params.profileId]),
  };
}

/**
 * Revalidate an exchange result against the current canonical store.
 *
 * A stable vault ref is not sufficient authority: reconnect can replace the
 * material behind that ref while provider I/O is running, so the resolved
 * refresh fingerprint is compared again under the store lock.
 */
export async function resolveOAuthRefreshAttemptAuthority(params: {
  store: AuthProfileStore;
  profileId: string;
  provider: string;
  attempt: Pick<OAuthRefreshAttempt, "attemptId" | "credentialHash" | "tombstoneAuthority">;
}): Promise<OAuthRefreshAttemptAuthority> {
  if (
    tombstoneAuthority(params.store.externalCliRemoved?.[params.profileId]) !==
    params.attempt.tombstoneAuthority
  ) {
    return { status: "superseded", reason: "operator_removed" };
  }
  const storedCredential = params.store.profiles[params.profileId]; // secret-scan-ok
  if (
    storedCredential?.type !== "oauth" ||
    normalizeProviderIdForAuth(storedCredential.provider) !==
      normalizeProviderIdForAuth(params.provider)
  ) {
    return { status: "superseded", reason: "profile_changed" };
  }
  const state = params.store.usageStats?.[params.profileId]?.oauthRefreshFailure;
  if (
    state?.kind !== "in_flight" ||
    state.attemptId !== params.attempt.attemptId ||
    state.credentialHash !== params.attempt.credentialHash
  ) {
    return { status: "superseded", reason: "refresh_attempt_replaced" };
  }

  let credential: ResolvedOAuthCredential; // secret-scan-ok: runtime credential type
  try {
    credential = await resolveOAuthCredential({
      // secret-scan-ok: runtime credential resolution
      profileId: params.profileId,
      credential: storedCredential, // secret-scan-ok: runtime credential object
    });
  } catch (error) {
    return { status: "credential_unavailable", error };
  }
  if (hashOAuthRefreshCredential(credential) !== params.attempt.credentialHash) {
    return { status: "superseded", reason: "credential_changed" };
  }
  return { status: "owned", credential, storedCredential };
}
