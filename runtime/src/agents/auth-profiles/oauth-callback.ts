/**
 * `onboard.oauth.callback`: redeem a pending sign-in.
 *
 * The entry point for the callback half of OAuth onboarding, and the module the
 * seam and the runtime handler reach for. It looks the session up, sweeps
 * expired ones, and dispatches to the provider that started the flow; the
 * provider-specific exchanges live beside it, one module each.
 */

import type { Logger } from "./account-identity.js";
import { handleAnthropicOAuthCallback } from "./oauth-callback-anthropic.js";
import { handleOpenAIOAuthCallback } from "./oauth-callback-openai.js";
import { handleXaiOAuthCallback } from "./oauth-callback-xai.js";
import { cleanExpiredSessions, pendingOAuthSessions } from "./oauth-start.js";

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
 */
export async function handleOnboardOAuthCallback(params: {
  sessionId?: unknown;
  callbackUrl?: unknown;
  stateDir: string;
  log: Logger;
}): Promise<{ ok: true; profileId: string } | { ok: false; error: string }> {
  const { stateDir, log } = params;

  const sessionId = typeof params.sessionId === "string" ? params.sessionId.trim() : "";
  if (!sessionId) {
    return { ok: false, error: "Missing sessionId" };
  }

  const callbackValue = typeof params.callbackUrl === "string" ? params.callbackUrl.trim() : "";
  if (!callbackValue) {
    return { ok: false, error: "Missing callbackUrl" };
  }

  // Look up the pending session.
  cleanExpiredSessions();
  const session = pendingOAuthSessions.get(sessionId);
  if (!session) {
    return {
      ok: false,
      error: "Session expired or not found. Please start again.",
    };
  }

  if (session.provider === "xai") {
    return handleXaiOAuthCallback(sessionId, callbackValue, session, stateDir, log);
  }
  if (session.provider === "anthropic") {
    return handleAnthropicOAuthCallback(sessionId, callbackValue, session, stateDir, log);
  }
  return handleOpenAIOAuthCallback(sessionId, callbackValue, session, stateDir, log);
}
