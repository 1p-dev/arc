import { resolvePlayerOneCanonicalAuthDir as getCanonicalAuthDir } from "../../canon/paths.js";
import type { ProviderDeviceSignIn, ProviderDeviceUserTokens } from "../../plugins/types.js";
import type { Logger } from "./account-identity.js";
import { flushAuthCaches, patchGatewayConfig } from "./auth-config-patch.js";
import type { DeviceSignInOutcome } from "./device-sign-in.js";
import {
  newRowMetadataForConnect,
  oauthConnectFailure,
  type OAuthConnectResult,
  preferredProfileIdForConnect,
  settleOAuthConnect,
  writeFailedFailure,
} from "./oauth-connect-common.js";
import { recordOAuthConnectResult } from "./oauth-connect-trail.js";
import { upsertOAuthAccountProfileVaultBacked } from "./profiles.js";
import { writeNewAccountPlacements } from "./routability.js";
import { updateAuthProfileStoreWithLock } from "./store.js";

/** Writes an account's metadata facts onto its stored credential, removing keys whose value is undefined. */
async function recordProfileAccountFacts(params: {
  profileId: string;
  agentDir: string;
  facts: Record<string, string | undefined>;
  log: Logger;
  logEvent?: string;
}): Promise<void> {
  await updateAuthProfileStoreWithLock({
    agentDir: params.agentDir,
    updater: (store) => {
      const credential = store.profiles[params.profileId]; // secret-scan-ok -- typed runtime value, not a literal secret
      const changed = Object.keys(params.facts).filter((key) => credential?.metadata?.[key] !== params.facts[key]);
      if (!credential || changed.length === 0) {
        return false;
      }
      const metadata: Record<string, string> = { ...credential.metadata };
      for (const [key, value] of Object.entries(params.facts)) {
        if (value === undefined) {
          delete metadata[key];
        } else {
          metadata[key] = value;
        }
      }
      credential.metadata = metadata;
      const eventName = params.logEvent ?? "provider-account-facts-changed";
      params.log.info(`evt=${eventName} profile=${params.profileId} facts=${changed.join(",")}`);
      return true;
    },
  });
}

/**
 * Finishes an OAuth device sign-in once the provider hands over user tokens:
 * verifies them via the provider plugin's `deviceSignIn.verifyTokens` hook,
 * stores the OAuth profile in the Vault, writes optional account facts and
 * new-account billing holds, settles reconnect intent, patches config and
 * flushes auth caches.
 */
export async function completeDeviceSignIn(params: {
  provider: string;
  deviceSignIn: Pick<ProviderDeviceSignIn, "verifyTokens">;
  tokens: ProviderDeviceUserTokens; // secret-scan-ok: runtime value, no literal
  originProfileId?: string;
  log?: Logger;
  stateDir: string;
}): Promise<DeviceSignInOutcome> {
  const { provider, deviceSignIn } = params;
  const log = params.log ?? { info: () => {}, warn: () => {}, error: () => {} };
  const done = (result: OAuthConnectResult) =>
    recordOAuthConnectResult({ log, provider, originProfileId: params.originProfileId, result });

  const verified = await deviceSignIn.verifyTokens({ tokens: params.tokens }); // secret-scan-ok: runtime value, no literal
  if (!verified.ok) {
    return done(oauthConnectFailure(verified.code, verified.error));
  }

  const agentDir = getCanonicalAuthDir();
  let stored: Awaited<ReturnType<typeof upsertOAuthAccountProfileVaultBacked>>;
  try {
    stored = await upsertOAuthAccountProfileVaultBacked({
      preferredProfileId: preferredProfileIdForConnect(provider, { profileId: params.originProfileId }),
      credential: {
        type: "oauth",
        provider,
        access: verified.credential.access,
        refresh: verified.credential.refresh,
        expires: verified.credential.expires,
        ...(verified.credential.clientId ? { clientId: verified.credential.clientId } : {}),
      },
      account: verified.account,
      ...(verified.replaceAccountMetadata !== false ? { replaceAccountMetadata: true } : {}),
      newProfileMetadata: newRowMetadataForConnect(params.originProfileId),
      agentDir,
    });
    if (verified.accountFacts && Object.keys(verified.accountFacts).length > 0) {
      await recordProfileAccountFacts({
        profileId: stored.profileId,
        agentDir,
        facts: verified.accountFacts,
        log,
        logEvent: verified.accountFactsLogEvent,
      });
    }
    if (verified.holdBillingUses && stored.created) {
      // Places are decided once, as for a new key: a use that can bill waits for the operator's OK.
      await updateAuthProfileStoreWithLock({
        agentDir,
        updater: (store) =>
          writeNewAccountPlacements({ store, profileId: stored.profileId, holdBillingUses: true }).length > 0,
      });
    }
  } catch (error) {
    return done(writeFailedFailure(provider, error));
  }

  const result = await settleOAuthConnect({
    provider,
    originProfileId: params.originProfileId,
    stored,
    expiresAt: verified.credential.expires,
    log,
  });
  await patchGatewayConfig(params.stateDir, stored.profileId, provider, "oauth", log);
  // The runtime's auth snapshot takes the new profile up.
  flushAuthCaches(log);
  return { ...done(result), ...(verified.login ? { login: verified.login } : {}) };
}
