/**
 * OAuth START: turning "connect <provider>" into the URL the operator signs in
 * at, plus the pending session that the callback later redeems.
 *
 * Generic dispatcher over provider plugins' `webOAuth.start` hooks. Each
 * provider owns its own authorize URL, PKCE/state conventions, and OIDC
 * discovery; this module owns the cross-graph pending-session map, expiry
 * checks, reconnect intent validation and durable connect trail.
 */

import crypto from "node:crypto";
import { resolveProviderWebOAuthWithPlugin } from "../../plugins/provider-runtime.runtime.js";
import { resolveGlobalMap, resolveGlobalSingleton } from "../../shared/global-singleton.js";
import type { Logger } from "./account-identity.js";
import type { OAuthConnectFailure } from "./oauth-connect-common.js";
import { recordOAuthConnectResult, recordOAuthConnectStart } from "./oauth-connect-trail.js";

/** The pending-session map's identity across module graphs. */
const PENDING_OAUTH_SESSIONS = Symbol.for("g1.onboard.pendingOAuthSessions");
/** The identity of this process's pending-session map, stamped into every
 * session id it issues. Global for the same reason the map is: both must live
 * and die together, so an id from before a restart is recognizable as one. */
const OAUTH_SESSION_BOOT = Symbol.for("g1.onboard.pendingOAuthSessions.boot");

/** Pending OAuth sessions, keyed by sessionId. Auto-expire after 10 min. */
export type PendingOAuthSession = {
  provider: string;
  verifier: string;
  state: string;
  createdAt: number;
  /** Optional PKCE challenge re-validated at token exchange (e.g. xAI). */
  challenge?: string;
  /** Optional token endpoint resolved from OIDC discovery at flow start. */
  tokenEndpoint?: string;
  /** Opaque provider-owned session metadata carried from start to callback. */
  data?: Record<string, unknown>;
  /** Reconnect intent (#485): the profile row the operator initiated from.
   * Survives start -> callback so allocation and retirement can honour it. */
  profileId?: string;
};

/**
 * Pending OAuth sessions, keyed by sessionId. Auto-expire after 10 min.
 *
 * ONE map across module graphs, deliberately, so start and callback always see
 * the same session even when evaluated from different module graphs.
 */
export const pendingOAuthSessions = resolveGlobalMap<string, PendingOAuthSession>(PENDING_OAUTH_SESSIONS);
export const OAUTH_SESSION_TTL_MS = 10 * 60 * 1000;

const oauthSessionBoot = resolveGlobalSingleton(OAUTH_SESSION_BOOT, () => crypto.randomBytes(6).toString("hex"));

/**
 * A pending sign-in's id: `<boot>.<issued, base 36>.<uuid>`.
 *
 * The uuid is what makes it unguessable; the other two parts exist so that a
 * callback whose session is gone can say WHY. The map lives in process memory,
 * so an operator who starts a sign-in, waits through a gateway restart or a
 * pod roll, and then pastes the code used to be told "Session expired or not
 * found", the same words as a sign-in left for an hour.
 */
export function newOAuthSessionId(issuedAt: number): string {
  return `${oauthSessionBoot}.${issuedAt.toString(36)}.${crypto.randomUUID()}`;
}

/**
 * Why a callback found no pending session under `sessionId`, as the failure
 * it returns: expired (older than the window, whatever else happened), lost to
 * a restart (issued by another process), or already used (issued here, inside
 * the window, and gone, which only a callback does). An id this gateway could
 * not have issued reads as expired.
 */
export function explainMissingOAuthSession(sessionId: string, now = Date.now()): OAuthConnectFailure {
  const [boot, issued, uuid] = sessionId.split(".");
  const issuedAt = issued ? parseInt(issued, 36) : NaN;
  if (!boot || !uuid || !Number.isSafeInteger(issuedAt)) {
    return {
      ok: false,
      code: "session_expired",
      error: "This sign-in has expired or was not found. Start the sign-in again.",
    };
  }
  if (now - issuedAt > OAUTH_SESSION_TTL_MS) {
    return {
      ok: false,
      code: "session_expired",
      error: `This sign-in expired: more than ${OAUTH_SESSION_TTL_MS / 60_000} minutes passed since it started. Start the sign-in again.`,
    };
  }
  if (boot !== oauthSessionBoot) {
    return {
      ok: false,
      code: "session_restarted",
      error: "This sign-in expired because Arc restarted after it began. Start the sign-in again.",
    };
  }
  return {
    ok: false,
    code: "session_used",
    error: "This sign-in has already been used, so its code cannot be sent again. Start the sign-in again.",
  };
}

export function cleanExpiredSessions(): void {
  const now = Date.now();
  for (const [id, session] of pendingOAuthSessions) {
    if (now - session.createdAt > OAUTH_SESSION_TTL_MS) {
      pendingOAuthSessions.delete(id);
    }
  }
}

/**
 * Handle `onboard.oauth.start` RPC.
 *
 * Delegates authorize-URL generation and PKCE/discovery to the provider
 * extension's `webOAuth.start` hook, then records the pending session.
 */
export async function handleOnboardOAuthStart(params: {
  provider?: unknown;
  profileId?: unknown;
  /** Where the start line goes; the durable trail is written regardless. */
  log?: Logger;
}): Promise<{ ok: true; authUrl: string; sessionId: string; flowType: string } | { ok: false; error: string }> {
  const provider = typeof params.provider === "string" ? params.provider.trim() : "";
  // Reconnect intent (#485): accepted only when it names a row of THIS provider.
  const rawProfileId = typeof params.profileId === "string" ? params.profileId.trim() : "";
  const originProfileId = rawProfileId && rawProfileId.startsWith(`${provider}:`) ? rawProfileId : undefined;

  cleanExpiredSessions();

  const sessionId = newOAuthSessionId(Date.now());
  // A sign-in that cannot begin is recorded like one that cannot finish, so
  // the trail never shows an operator's attempt as nothing at all.
  const startFailed = (error: string) => {
    const failure: OAuthConnectFailure = { ok: false, code: "start_failed", error };
    recordOAuthConnectResult({ log: params.log, provider: provider || "unknown", originProfileId, result: failure });
    return { ok: false as const, error };
  };

  if (!provider) {
    return startFailed("Unsupported OAuth provider: (empty)");
  }

  let webOAuth: Awaited<ReturnType<typeof resolveProviderWebOAuthWithPlugin>>;
  try {
    webOAuth = await resolveProviderWebOAuthWithPlugin({ provider });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return startFailed(`Could not start the ${provider} sign-in: ${reason}. Try again in a moment.`);
  }
  if (!webOAuth) {
    return startFailed(`Unsupported OAuth provider: ${provider}`);
  }

  let started: Awaited<ReturnType<typeof webOAuth.start>>;
  try {
    started = await webOAuth.start();
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return startFailed(`Could not start the ${provider} sign-in: ${reason}. Try again in a moment.`);
  }

  if (!started.ok) {
    return startFailed(started.error);
  }

  pendingOAuthSessions.set(sessionId, {
    provider,
    verifier: started.session.verifier,
    state: started.session.state,
    ...(started.session.challenge ? { challenge: started.session.challenge } : {}),
    ...(started.session.tokenEndpoint ? { tokenEndpoint: started.session.tokenEndpoint } : {}),
    ...(started.session.data ? { data: started.session.data } : {}),
    ...(originProfileId ? { profileId: originProfileId } : {}),
    createdAt: Date.now(),
  });
  recordOAuthConnectStart({ log: params.log, provider, originProfileId });

  return { ok: true, authUrl: started.authUrl, sessionId, flowType: started.flowType };
}
