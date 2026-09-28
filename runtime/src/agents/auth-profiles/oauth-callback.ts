/**
 * `onboard.oauth.callback`: redeem a pending sign-in.
 *
 * The entry point for the callback half of OAuth onboarding, and the module the
 * seam and the runtime handler reach for. It looks the session up, sweeps
 * expired ones, and dispatches to the provider that started the flow; the
 * provider-specific exchanges live beside it, one module each.
 *
 * It is also the one place every sign-in ENDS, so it owns the record of how it
 * ended: one gateway log line and one durable diagnostic event per callback,
 * success or failure. On 2026-09-28 an operator reported signing an account
 * back in while the dashboard kept calling it signed out, and nothing on the
 * tenant could say whether that sign-in had ever reached it: a success wrote
 * no durable event, several failures (an expired session among them) wrote
 * nothing at all, and the gateway log had gone with the pod it was written in.
 */

import type { Logger } from "./account-identity.js";
import { handleAnthropicOAuthCallback } from "./oauth-callback-anthropic.js";
import { handleOpenAIOAuthCallback } from "./oauth-callback-openai.js";
import { handleXaiOAuthCallback } from "./oauth-callback-xai.js";
import { oauthConnectFailure, type OAuthConnectResult } from "./oauth-connect-common.js";
import { recordOAuthConnectResult } from "./oauth-connect-trail.js";
import { cleanExpiredSessions, explainMissingOAuthSession, pendingOAuthSessions } from "./oauth-start.js";

/**
 * Handle `onboard.oauth.callback` RPC.
 *
 * For OpenAI Codex: receives the callback URL the user pasted (from the
 * localhost redirect), extracts the auth code, exchanges it for tokens.
 *
 * For Anthropic: receives the raw authorization code the user copied from
 * the callback page, exchanges it for OAuth tokens with refresh.
 *
 * Params:
 * - sessionId: string
 * - callbackUrl: string (OpenAI: full URL; Anthropic: raw auth code)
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

  let result: OAuthConnectResult;
  try {
    if (session.provider === "xai") {
      result = await handleXaiOAuthCallback(sessionId, callbackValue, session, stateDir, log);
    } else if (session.provider === "anthropic") {
      result = await handleAnthropicOAuthCallback(sessionId, callbackValue, session, stateDir, log);
    } else {
      result = await handleOpenAIOAuthCallback(sessionId, callbackValue, session, stateDir, log);
    }
  } catch (error) {
    recordOAuthConnectResult({
      log,
      provider: session.provider,
      originProfileId: session.profileId,
      result: oauthConnectFailure("internal_error", "OAuth callback failed"),
    });
    throw error;
  }
  return recordOAuthConnectResult({
    log,
    provider: session.provider,
    originProfileId: session.profileId,
    result,
  });
}
