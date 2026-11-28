/**
 * `onboard.oauth.callback`: redeem a pending sign-in.
 *
 * Generic dispatcher over provider plugins' `webOAuth.callback` hooks. Each
 * provider owns input parsing and token exchange; this module owns the pending
 * session lookup, error formatting and durable connect trail, account identity
 * collection/backfill, Vault-backed profile persistence, reconnect retirement,
 * gateway config patching, auth cache flushing and CLI projection.
 */

import { resolvePlayerOneCanonicalAuthDir as getCanonicalAuthDir } from "../../canon/paths.js";
import { resolveProviderWebOAuthWithPlugin } from "../../plugins/provider-runtime.runtime.js";
import { bindAccountToCredential, collectAccountProfileWithMeta } from "./account-identity.js";
import type { Logger } from "./account-identity.js";
import { flushAuthCaches, patchGatewayConfig } from "./auth-config-patch.js";
import { projectCliCredentials } from "./cli-projection.js";
import { backfillIdentitiesForOAuthConnect, scheduleConnectAccountBackfill } from "./connect-identity-backfill.js";
import {
  exchangeRejectedFailure,
  exchangeUnreachableFailure,
  incompleteTokensFailure,
  newRowMetadataForConnect,
  oauthConnectFailure,
  preferredProfileIdForConnect,
  settleOAuthConnect,
  writeFailedFailure,
  type OAuthConnectResult,
  type OAuthCredential,
} from "./oauth-connect-common.js";
import { recordOAuthConnectResult } from "./oauth-connect-trail.js";
import { writeOAuthDiagnosticEvent } from "./oauth-debug-log.js";
import { cleanExpiredSessions, explainMissingOAuthSession, pendingOAuthSessions } from "./oauth-start.js";
import { upsertOAuthAccountProfileVaultBacked } from "./profiles.js";
import { loadAuthProfileStore } from "./store.js";

/**
 * Handle `onboard.oauth.callback` RPC.
 *
 * Params:
 * - sessionId: string
 * - callbackUrl: string (full redirect URL or raw authorization code, per provider)
 * - profileId: string, optional: the row the UI started this sign-in from.
 *   Read ONLY when the session is gone, to say which row the failure belongs
 *   to; the session's own record of it wins whenever there is one.
 */
export async function handleOnboardOAuthCallback(params: {
  sessionId?: unknown;
  callbackUrl?: unknown;
  profileId?: unknown;
  stateDir: string;
  log: Logger;
}): Promise<OAuthConnectResult> {
  const { stateDir, log } = params;

  const sessionId = typeof params.sessionId === "string" ? params.sessionId.trim() : "";
  if (!sessionId) {
    return recordOAuthConnectResult({ log, result: oauthConnectFailure("missing_input", "Missing sessionId") });
  }

  const callbackValue = typeof params.callbackUrl === "string" ? params.callbackUrl.trim() : "";
  // Look the session up before judging the pasted value, so a failure can name
  // the provider and the row the sign-in was started from.
  cleanExpiredSessions();
  const session = pendingOAuthSessions.get(sessionId);
  if (!callbackValue) {
    return recordOAuthConnectResult({
      log,
      provider: session?.provider,
      originProfileId: session?.profileId,
      result: oauthConnectFailure("missing_input", "Missing callbackUrl"),
    });
  }
  if (!session) {
    // The pending session lives in process memory: an expired one, an already
    // redeemed one, and one started before a gateway restart all land here,
    // and the id says which. The session that would have named the row is the
    // thing that is missing, so the UI's word for it labels the record.
    const hinted = typeof params.profileId === "string" ? params.profileId.trim() : "";
    const originProfileId = /^[a-z0-9-]+:\S+$/i.test(hinted) ? hinted : undefined;
    return recordOAuthConnectResult({
      log,
      provider: originProfileId?.slice(0, originProfileId.indexOf(":")),
      originProfileId,
      result: explainMissingOAuthSession(sessionId),
    });
  }

  const provider = session.provider;

  let result: OAuthConnectResult;
  try {
    const webOAuth = await resolveProviderWebOAuthWithPlugin({ provider });
    if (!webOAuth) {
      pendingOAuthSessions.delete(sessionId);
      result = oauthConnectFailure("internal_error", `Unsupported OAuth provider: ${provider}`);
    } else {
      const exchanged = await webOAuth.callback({ callbackValue, session, log });
      if (!exchanged.ok) {
        if (exchanged.consumeSession) {
          pendingOAuthSessions.delete(sessionId);
        }
        if (exchanged.exchangeError?.kind === "unreachable") {
          writeOAuthDiagnosticEvent("oauth_exchange_FAILED", {
            source: "oauth_connect",
            provider,
            status: "exchange_failed",
            code: exchanged.exchangeError.networkCode,
          });
          result = exchangeUnreachableFailure(provider, exchanged.exchangeError.cause);
        } else if (exchanged.exchangeError?.kind === "rejected") {
          writeOAuthDiagnosticEvent("oauth_exchange_FAILED", {
            source: "oauth_connect",
            provider,
            status: exchanged.exchangeError.status,
            code: exchanged.exchangeError.oauthErrorCode ?? "provider_rejected",
          });
          result = exchangeRejectedFailure(
            provider,
            exchanged.exchangeError.status,
            exchanged.exchangeError.oauthErrorCode,
          );
        } else if (exchanged.exchangeError?.kind === "incomplete_tokens") {
          result = incompleteTokensFailure(provider);
        } else {
          result = oauthConnectFailure(exchanged.code, exchanged.error ?? "OAuth callback failed");
        }
      } else {
        // Clean up session once tokens have been obtained.
        pendingOAuthSessions.delete(sessionId);

        // Resolve the account identity FIRST so a second subscription gets its
        // own profile id instead of overwriting the first.
        const collected = await collectAccountProfileWithMeta({
          provider,
          access: exchanged.credential.access,
          ...(exchanged.idToken ? { idToken: exchanged.idToken } : {}), // secret-scan-ok: runtime variable, no literal
        });
        const account = collected?.account;
        await backfillIdentitiesForOAuthConnect(provider, account, log);

        const oauthCred: OAuthCredential = {
          type: "oauth",
          provider,
          access: exchanged.credential.access,
          refresh: exchanged.credential.refresh,
          expires: exchanged.credential.expires,
          ...(exchanged.credential.clientId ? { clientId: exchanged.credential.clientId } : {}),
        };
        if (account) {
          bindAccountToCredential(account, oauthCred);
        }

        const replaceAccountMetadata = exchanged.replaceAccountMetadata ?? !(collected?.mergeExisting === true);
        let stored: Awaited<ReturnType<typeof upsertOAuthAccountProfileVaultBacked>> | undefined;
        let writeFailure: OAuthConnectResult | undefined;
        try {
          stored = await upsertOAuthAccountProfileVaultBacked({
            preferredProfileId: preferredProfileIdForConnect(provider, session),
            credential: oauthCred,
            account,
            ...(replaceAccountMetadata ? { replaceAccountMetadata: true } : {}),
            newProfileMetadata: newRowMetadataForConnect(session.profileId),
            agentDir: getCanonicalAuthDir(),
          });
        } catch (err) {
          writeFailure = writeFailedFailure(provider, err);
        }

        if (!stored) {
          result = writeFailure ?? writeFailedFailure(provider, new Error("Auth profile store unavailable"));
        } else {
          const profileId = stored.profileId;
          result = await settleOAuthConnect({
            provider,
            originProfileId: session.profileId,
            stored,
            expiresAt: oauthCred.expires,
            log,
          });
          if (!account) {
            scheduleConnectAccountBackfill(
              profileId,
              {
                provider,
                access: exchanged.credential.access,
                ...(exchanged.idToken ? { idToken: exchanged.idToken } : {}), // secret-scan-ok: runtime variable, no literal
                credentialExpiresAt: oauthCred.expires,
              }, // secret-scan-ok: runtime token references, not literals
              log,
            );
          }
          await patchGatewayConfig(stateDir, profileId, provider, "oauth", log);

          const projection = exchanged.cliProjection;
          const runCliProjection = async () => {
            if (!projection) {
              return;
            }
            if (projection.onlyIfConnectedProfile) {
              await projectCliCredentials(
                projection.harness,
                log,
                "oauth-connect",
                loadAuthProfileStore({ mode: "canonical-no-external-sync" }),
                profileId,
              );
            } else {
              await projectCliCredentials(projection.harness, log, "oauth-connect");
            }
          };
          if (projection?.order === "beforeFlush") {
            await runCliProjection();
            flushAuthCaches(log);
          } else {
            flushAuthCaches(log);
            if (projection?.order === "afterFlush") {
              await runCliProjection();
            }
          }
        }
      }
    }
  } catch (error) {
    recordOAuthConnectResult({
      log,
      provider,
      originProfileId: session.profileId,
      result: oauthConnectFailure("internal_error", "OAuth callback failed"),
    });
    throw error;
  }

  return recordOAuthConnectResult({
    log,
    provider,
    originProfileId: session.profileId,
    result,
  });
}
