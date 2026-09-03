/**
 * What all three provider callbacks share: the OAuth credential shape they
 * build, and the reconnect-from-a-row semantics (#485).
 *
 * The reconnect pair is the subtle part. When the operator starts a sign-in
 * from a specific row and allocation lands somewhere else -- because the
 * identities did not provably match -- a terminally dead origin row is retired
 * so it cannot linger as a parallel signed-out ghost, and its operator-assigned
 * name follows the intent onto the row the sign-in did land on. A LIVE origin is
 * never touched: signing into a different account from a working row's button
 * must not delete the working row.
 */

import { resolveEasyCanonicalAuthDir as getCanonicalAuthDir } from "../../canon/paths.js";
import { textFromUnknown } from "../../shared/unknown-text.js";
import type { Logger } from "./account-identity.js";
import { deleteAuthProfile } from "./profiles.js";
import { loadAuthProfileStore } from "./store.js";
import type { AuthProfileCredential as CoreAuthProfileCredential } from "./types.js";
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
 * row's operator-assigned name follows the operator's intent onto whichever
 * row the fresh sign-in lands on. Writer-stated metadata wins in the shared
 * carry-forward, so attaching it to the outgoing credential is sufficient.
 */
export function carryNameFromDeadOrigin(
  credential: CoreAuthProfileCredential, // secret-scan-ok: shape only
  originProfileId: string | undefined,
  log: Logger,
): void {
  if (!originProfileId) {
    return;
  }
  try {
    const store = loadAuthProfileStore({ mode: "canonical-no-external-sync" });
    const origin = store.profiles[originProfileId];
    const name = (origin?.metadata as { displayName?: string } | undefined)?.displayName;
    const stats = store.usageStats?.[originProfileId] as OAuthRefreshFailureKindCarrier | undefined;
    const terminal = stats?.oauthRefreshFailure?.kind === "terminal";
    if (origin && terminal && typeof name === "string" && name.trim()) {
      credential.metadata = {
        ...credential.metadata,
        displayName: name.trim(),
      };
      log.info(`[oauth-reconnect] carrying name "${name.trim()}" from dead origin ${originProfileId}`);
    }
  } catch {
    // Best effort; the reconnect itself must not fail over a name.
  }
}

/**
 * Reconnect-from-a-row semantics, part two (#485): when the operator initiated
 * the flow from profile X but allocation (correctly) chose a different row --
 * the identities did not provably match -- a terminally dead X is superseded
 * and must not linger as a parallel signed-out ghost. Retire it. A LIVE X is
 * never touched: signing into a different account from a working row's button
 * must not delete the working row.
 */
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
    const stats = store.usageStats?.[origin] as OAuthRefreshFailureKindCarrier | undefined;
    if (stats?.oauthRefreshFailure?.kind !== "terminal") {
      params.log.info(`[oauth-reconnect] origin ${origin} is live; keeping it alongside ${params.chosenProfileId}`);
      return;
    }
    const removed = await deleteAuthProfile({ profileId: origin, agentDir });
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
