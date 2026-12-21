/**
 * What all three provider callbacks share: the OAuth credential shape they
 * build, the result they return, and the reconnect-from-a-row semantics (#485).
 *
 * The reconnect is the subtle part. When the operator starts a sign-in from a
 * specific row, the sign-in can land in three places:
 *
 * - on that row, because the incoming account provably is that account:
 *   `reconnected`, the ordinary case;
 * - on a NEW row, because the identities did not provably match: `replaced`.
 *   A terminally dead origin is then retired so it cannot linger as a parallel
 *   signed-out ghost, and its operator-assigned name follows the intent onto
 *   the new row. A LIVE origin is never touched: signing into a different
 *   account from a working row's button must not delete the working row;
 * - on ANOTHER EXISTING row, because the browser signed in as a different
 *   account that is already connected (several accounts, one browser, and
 *   the sign-in page picked whichever was active): `other_account`. The origin
 *   was not reconnected, so this is a failure the operator must be told about,
 *   never a quiet success. The other account keeps its own name and the
 *   origin stays where it is; renaming one and retiring the other would leave
 *   a healthy card under the wrong name and delete the account the operator
 *   was trying to fix.
 */

import { resolvePlayerOneCanonicalAuthDir as getCanonicalAuthDir } from "../../canon/paths.js";
import { providerConsumerLabel } from "../../canon/provider-account-subject.js";
import { textFromUnknown } from "../../shared/unknown-text.js";
import type { Logger } from "./account-identity.js";
import { describeStoredProviderAccount } from "./account-subject.js";
import { isRouterOwnedProfile } from "./accounts.js";
import type { OAuthConnectFailureCode, OAuthConnectOutcome } from "./oauth-connect-codes.js";
import { exchangeNetworkCode, OAUTH_EXCHANGE_TIMEOUT_MS } from "./oauth-error-code.js";
import { deleteAuthProfile } from "./profiles.js";
import { loadAuthProfileStore } from "./store.js";
import type { AuthProfileStore } from "./types.js";

export type { OAuthConnectFailureCode, OAuthConnectOutcome } from "./oauth-connect-codes.js";
export { exchangeNetworkCode, OAUTH_EXCHANGE_TIMEOUT_MS };

export type OAuthCredential = {
  type: "oauth";
  provider: string;
  access: string;
  refresh: string;
  expires: number;
  clientId?: string;
};

/** The one usage-stats field the reconnect helpers read; the plugin-side
 * ambient SDK type keeps usageStats entries opaque. */
type OAuthRefreshFailureKindCarrier = {
  oauthRefreshFailure?: { kind?: string };
};

/**
 * Name continuity for reconnect-from-a-row (#485): a terminally dead origin
 * row's operator-assigned name, for the NEW row a reconnect opens. A pure read;
 * the write applies it only when allocation really opened a row
 * (`newProfileMetadata`), so a sign-in that lands on another connected account
 * never renames that account.
 */
export function deadOriginName(originProfileId: string | undefined): string | undefined {
  if (!originProfileId) {
    return undefined;
  }
  try {
    const store = loadAuthProfileStore({ mode: "canonical-no-external-sync" });
    const origin = store.profiles[originProfileId];
    const name = (origin?.metadata as { displayName?: string } | undefined)?.displayName;
    const stats = store.usageStats?.[originProfileId] as OAuthRefreshFailureKindCarrier | undefined;
    const terminal = stats?.oauthRefreshFailure?.kind === "terminal";
    return origin && terminal && typeof name === "string" && name.trim() ? name.trim() : undefined;
  } catch {
    // Best effort; the reconnect itself must not fail over a name.
    return undefined;
  }
}

/** The operator metadata a reconnect's NEW row inherits, if any. */
export function newRowMetadataForConnect(originProfileId: string | undefined): Record<string, string> | undefined {
  const name = deadOriginName(originProfileId);
  return name ? { displayName: name } : undefined;
}

/**
 * Reconnect-from-a-row semantics, part two (#485): when the operator initiated
 * the flow from profile X but allocation (correctly) chose a different row --
 * the identities did not provably match -- a terminally dead X is superseded
 * and must not linger as a parallel signed-out ghost. Retire it. A LIVE X is
 * never touched: signing into a different account from a working row's button
 * must not delete the working row.
 */
/** How many places depend on `origin` (0 when none), or "unread" when the check could not read every store. */
async function originDependents(origin: string): Promise<number | "unread"> {
  try {
    const [{ checkAccountDependents }, { liveRetargetStores }, { listAccountPools }] = await Promise.all([
      import("../providers/retarget/retarget.js"),
      import("../providers/retarget/stores.js"),
      import("../routing/pools-store.js"),
    ]);
    const check = await checkAccountDependents(liveRetargetStores(), [origin], { pools: listAccountPools });
    return check.unread.length > 0 ? "unread" : check.total;
  } catch {
    return "unread";
  }
}

export async function retireSupersededDeadOriginProfile(params: {
  originProfileId: string | undefined;
  chosenProfileId: string;
  log: Logger;
}): Promise<void> {
  const origin = params.originProfileId;
  if (!origin || origin === params.chosenProfileId) {
    return;
  }
  try {
    const agentDir = getCanonicalAuthDir();
    const store = loadAuthProfileStore({ mode: "canonical-no-external-sync" });
    if (!store.profiles[origin]) {
      return;
    }
    if (isRouterOwnedProfile(store, origin)) {
      // A router's account is the router's to remove (T-1206), whatever a direct sign-in did.
      params.log.info(
        `[oauth-reconnect] origin ${origin} is a router account; keeping it alongside ${params.chosenProfileId}`,
      );
      return;
    }
    const stats = store.usageStats?.[origin] as OAuthRefreshFailureKindCarrier | undefined;
    if (stats?.oauthRefreshFailure?.kind !== "terminal") {
      params.log.info(`[oauth-reconnect] origin ${origin} is live; keeping it alongside ${params.chosenProfileId}`);
      return;
    }
    // Nobody asked for this removal, so it never strips or moves what still names the old account: while anything
    // depends on it (a pinned chat, a rule, an agent's model, a pool it would leave empty), it stays, dead and unused,
    // for the owner to repoint and remove by hand. A check that cannot run keeps it too.
    const dependents = await originDependents(origin);
    if (dependents !== 0) {
      params.log.info(
        `[oauth-reconnect] kept superseded dead profile ${origin}: ${dependents === "unread" ? "what uses it could not be read" : `${dependents} place(s) still use it`}; reconnect landed on ${params.chosenProfileId}`,
      );
      return;
    }
    const removed = await deleteAuthProfile({ profileId: origin, agentDir, removedBy: "reconnect-retired" });
    params.log.info(
      `[oauth-reconnect] retired superseded dead profile ${origin} (status=${removed.status}) after reconnect landed on ${params.chosenProfileId}`,
    );
  } catch (err) {
    // Retirement is cleanup, never a reason to fail a successful reconnect.
    params.log.warn(`[oauth-reconnect] could not retire ${origin}: ${textFromUnknown(err)}`);
  }
}

/**
 * The profile row a connect should PREFER: the one the operator started the
 * reconnect from, or the provider's default row when there was no such intent.
 *
 * A preference, not a decision. `chooseOAuthProfileId` honours it only when the
 * row is free, and otherwise allocates by proven identity match -- so naming a
 * row here can never overwrite somebody else's credential.
 *
 * One helper because there were three copies of this expression, one per
 * provider callback, identical but for the provider string. #485's remaining
 * work changes what counts as an intent; it should have a single place to
 * change it, and a single place that is tested.
 */
export function preferredProfileIdForConnect(provider: string, session: { profileId?: string }): string {
  return session.profileId ?? `${provider}:default`;
}

export type OAuthConnectSuccess = {
  ok: true;
  profileId: string;
  outcome: Exclude<OAuthConnectOutcome, "other_account">;
  /** Whether allocation opened a new row or rebound an existing one. */
  created: boolean;
  /** The new credential's expiry, for the durable trail. */
  expiresAt: number;
};

export type OAuthConnectFailure = {
  ok: false;
  /** Operator-facing words; never logged, since they can echo provider text. */
  error: string;
  code: OAuthConnectFailureCode;
  /** Set when a credential WAS written although the sign-in failed its intent:
   * the account it landed on, which callers must announce as changed. */
  wroteProfileId?: string;
};

export type OAuthConnectResult = OAuthConnectSuccess | OAuthConnectFailure;

export function oauthConnectFailure(code: OAuthConnectFailureCode, error: string): OAuthConnectFailure {
  return { ok: false, code, error };
}

/** The provider's token endpoint could not be reached, or did not answer in time. */
export function exchangeUnreachableFailure(provider: string, error: unknown): OAuthConnectFailure {
  const why =
    exchangeNetworkCode(error) === "request_timeout"
      ? `it did not answer within ${OAUTH_EXCHANGE_TIMEOUT_MS / 1000} seconds`
      : "a network error";
  return oauthConnectFailure(
    "exchange_unreachable",
    `Arc could not reach ${providerConsumerLabel(provider)} to finish the sign-in (${why}). Start the sign-in again.`,
  );
}

/**
 * The provider's token endpoint refused the code. Worded from the HTTP status
 * and the provider's structured error code (allowlisted, never its prose), so
 * the operator can tell a wrong or reused code from an outage. On an
 * authorization-code grant `invalid_grant` is the code itself: mistyped,
 * already redeemed, or past its short life. That is not the refresh meaning
 * canon/oauth-refresh-codes.ts owns, where it says the stored credential died.
 */
export function exchangeRejectedFailure(
  provider: string,
  status: number,
  providerCode: string | undefined,
): OAuthConnectFailure {
  const label = providerConsumerLabel(provider);
  const detail = `HTTP ${status}${providerCode ? `, ${providerCode}` : ""}`;
  let error: string;
  if (providerCode === "invalid_grant") {
    error =
      `${label} did not accept that code (${detail}): it is wrong, has already been used or has expired. ` +
      "Start the sign-in again and paste the new code.";
  } else if (status === 429) {
    error = `${label} is limiting sign-in attempts (${detail}). Wait a minute, then start the sign-in again.`;
  } else if (status >= 500) {
    error = `${label}'s sign-in service failed (${detail}). Wait a moment, then start the sign-in again.`;
  } else {
    error = `${label} refused the sign-in (${detail}). Start the sign-in again.`;
  }
  return oauthConnectFailure("exchange_rejected", error);
}

/** The token response lacked a token or an expiry. */
export function incompleteTokensFailure(provider: string): OAuthConnectFailure {
  return oauthConnectFailure(
    "incomplete_tokens",
    `${providerConsumerLabel(provider)} answered without the sign-in tokens Arc needs. Start the sign-in again.`,
  );
}

/** The credential could not be stored. */
export function writeFailedFailure(provider: string, error: unknown): OAuthConnectFailure {
  return oauthConnectFailure(
    "write_failed",
    `Arc could not save the ${providerConsumerLabel(provider)} sign-in: ${textFromUnknown(error)}. Start the sign-in again.`,
  );
}

/** Classify where a written sign-in landed. Pure; the tests pin the table. */
export function oauthConnectOutcome(params: {
  originProfileId: string | undefined;
  profileId: string;
  created: boolean;
}): OAuthConnectOutcome {
  if (!params.originProfileId) {
    return "connected";
  }
  if (params.originProfileId === params.profileId) {
    return "reconnected";
  }
  return params.created ? "replaced" : "other_account";
}

/**
 * Finish the reconnect half of a written sign-in: classify it, retire a dead
 * origin a new row replaced, and turn a sign-in that landed on another
 * connected account into the failure the operator must see.
 *
 * Every provider callback calls this once, after its store write and its
 * provider-specific tail, and returns what it returns.
 */
export async function settleOAuthConnect(params: {
  provider: string;
  originProfileId: string | undefined;
  stored: { profileId: string; created: boolean; store: AuthProfileStore };
  expiresAt: number;
  log: Logger;
}): Promise<OAuthConnectResult> {
  const { profileId, created, store } = params.stored;
  const outcome = oauthConnectOutcome({ originProfileId: params.originProfileId, profileId, created });
  if (outcome === "other_account") {
    return {
      ok: false,
      code: "other_account",
      wroteProfileId: profileId,
      error: otherAccountMessage({
        provider: params.provider,
        originProfileId: params.originProfileId!,
        landedProfileId: profileId,
        store,
      }),
    };
  }
  if (outcome === "replaced") {
    // The new row takes the pools of the row it reconnects, before that row may be retired (D-1207 review P1-1).
    try {
      const { inheritAccountPools } = await import("../routing/pools-store.js");
      inheritAccountPools(params.originProfileId!, profileId);
    } catch (err) {
      params.log.warn(
        `[oauth-reconnect] could not carry ${params.originProfileId}'s pools to ${profileId}: ${textFromUnknown(err)}`,
      );
    }
    await retireSupersededDeadOriginProfile({
      originProfileId: params.originProfileId,
      chosenProfileId: profileId,
      log: params.log,
    });
  }
  return { ok: true, profileId, outcome, created, expiresAt: params.expiresAt };
}

/**
 * The words for a reconnect that signed in as the wrong account. Names both
 * accounts the way every other surface does, so the operator can see which
 * account the browser used and which one still needs signing in.
 */
function otherAccountMessage(params: {
  provider: string;
  originProfileId: string;
  landedProfileId: string;
  store: AuthProfileStore;
}): string {
  const landed = describeStoredProviderAccount(params.store, params.landedProfileId, params.provider);
  const origin = describeStoredProviderAccount(params.store, params.originProfileId, params.provider);
  const wanted = origin.account ? `the account ${origin.account} uses` : `the account you meant to reconnect`;
  return (
    `That sign-in was for ${landed.subject}, which is already connected, so ${origin.subject} was not ` +
    `reconnected. On ${origin.provider}'s sign-in page, switch to ${wanted}, then try again.`
  );
}
