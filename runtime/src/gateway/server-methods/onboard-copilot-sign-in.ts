import { completeCopilotSignIn } from "../../agents/auth-profiles/copilot-device-sign-in-store.js";
import {
  copilotSignInStatus,
  liveCopilotSignInDeps,
  startCopilotSignIn,
} from "../../agents/auth-profiles/copilot-device-sign-in.js";
import { recordOAuthConnectStart } from "../../agents/auth-profiles/oauth-connect-trail.js";
import { GITHUB_COPILOT_PROVIDER_ID } from "../../agents/providers/github-copilot-api.js";
import { resolvePlayerOneStateDir } from "../../canon/paths.js";
import type { GatewayRequestHandlerOptions, RespondFn } from "./types.js";

/**
 * The gateway's half of "Sign in with GitHub" for GitHub Copilot (`agents/auth-profiles/copilot-device-sign-in.ts`).
 * `onboard.oauth.start` for github-copilot answers the code the person enters on GitHub and a session id; the gateway
 * then finishes the sign-in by itself, and `onboard.oauth.status` reads where it stands. A page and an agent use the
 * same two methods.
 */

/** Starts a sign-in. `profileId`, when it names a Copilot row, signs that account back in. */
export async function startCopilotDeviceSignIn(params: {
  profileId: unknown;
  respond: RespondFn;
  log: GatewayRequestHandlerOptions["context"]["logGateway"];
  /** Tells listening pages the accounts changed, once a sign-in has written one. */
  onAccountChanged: () => void;
}): Promise<void> {
  const raw = typeof params.profileId === "string" ? params.profileId.trim() : "";
  // A reconnect names a row of this provider, or nothing.
  const originProfileId = raw.startsWith(`${GITHUB_COPILOT_PROVIDER_ID}:`) ? raw : undefined;
  const started = await startCopilotSignIn({
    ...(originProfileId ? { originProfileId } : {}),
    log: params.log,
    deps: liveCopilotSignInDeps(async (finish) => {
      const result = await completeCopilotSignIn({ ...finish, stateDir: resolvePlayerOneStateDir() });
      if (result.ok || result.wroteProfileId) {
        params.onAccountChanged();
      }
      return result;
    }),
  });
  if (!started.ok) {
    params.respond(false, undefined, {
      code: "onboard_oauth_failed",
      message: started.error,
      details: { reason: "start_failed" },
    });
    return;
  }
  recordOAuthConnectStart({ log: params.log, provider: GITHUB_COPILOT_PROVIDER_ID, originProfileId });
  const { signIn } = started;
  params.respond(true, {
    authUrl: signIn.verificationUri,
    sessionId: signIn.sessionId,
    flowType: "device",
    userCode: signIn.userCode,
    expiresAt: signIn.expiresAt,
  });
}

/**
 * The state of a sign-in by its session id: waiting for the code, done (with the account), declined, expired or
 * failed. A read of the gateway's own record: it never reaches GitHub, however often it is asked.
 */
export function readCopilotDeviceSignIn(params: unknown, respond: RespondFn): void {
  const raw = params && typeof params === "object" ? (params as { sessionId?: unknown }).sessionId : undefined;
  const sessionId = typeof raw === "string" ? raw.trim() : "";
  const signIn = sessionId ? copilotSignInStatus(sessionId) : undefined;
  if (!signIn) {
    respond(false, undefined, {
      code: "onboard_oauth_failed",
      message: "No sign-in with that id is waiting here: it ended long ago, Arc restarted, or it was never started.",
      details: { reason: "session_expired" },
    });
    return;
  }
  respond(true, signIn);
}
