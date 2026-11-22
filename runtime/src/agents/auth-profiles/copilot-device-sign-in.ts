import { resolveGlobalMap } from "../../shared/global-singleton.js";
import {
  type CopilotDeviceCodeRequest,
  type CopilotDeviceTokenPoll,
  type CopilotUserTokens,
  pollCopilotDeviceToken,
  requestCopilotDeviceCode,
  SLOW_DOWN_STEP_MS,
} from "../providers/github-copilot-device-flow.js";
import type { Logger } from "./account-identity.js";
import type { OAuthConnectResult } from "./oauth-connect-common.js";
import { newOAuthSessionId } from "./oauth-start.js";

/**
 * "Sign in with GitHub" for GitHub Copilot, one sign-in at a time per session id (the device flow itself:
 * `providers/github-copilot-device-flow.ts`). Starting one asks GitHub for a code and keeps the device code here; the
 * gateway then polls GitHub by itself, no faster than GitHub allows, until the person approves, declines or the code
 * expires, and stores the account when they approve. A page or an agent reads only the sign-in's state by its id:
 * nothing a caller sends reaches GitHub, so a caller can neither flood GitHub nor name a device code of its own, and
 * the device code never leaves the gateway.
 */

export type CopilotSignInStatus = "pending" | "done" | "denied" | "expired" | "failed";

/** What a page or an agent is told about a sign-in: never its device code. */
export type CopilotSignInView = {
  sessionId: string;
  status: CopilotSignInStatus;
  userCode: string;
  verificationUri: string;
  expiresAt: number;
  profileId?: string;
  error?: string;
};

type Session = CopilotSignInView & {
  deviceCode: string;
  intervalMs: number;
  polling: boolean;
  originProfileId?: string;
  /** When it ended, for how long its state stays readable. */
  finishedAt?: number;
};

export type CopilotSignInDeps = {
  requestCode: () => Promise<CopilotDeviceCodeRequest>;
  poll: (deviceCode: string) => Promise<CopilotDeviceTokenPoll>;
  /** Proves the token with GitHub Copilot and stores the account; the sign-in's outcome. */
  complete: (params: {
    tokens: CopilotUserTokens; // secret-scan-ok: a type, no value
    originProfileId?: string;
    log?: Logger;
  }) => Promise<OAuthConnectResult>;
  now: () => number;
  schedule: (run: () => void, ms: number) => void;
};

/** At most this many sign-ins wait at once: each holds a code GitHub is asked about every few seconds. */
export const MAX_PENDING_COPILOT_SIGN_INS = 3;
/** A finished sign-in's state stays readable this long, then goes. */
const FINISHED_KEPT_MS = 10 * 60_000;

const sessions = resolveGlobalMap<string, Session>(Symbol.for("player-one.copilot-device-sign-ins"));
/** Starts asking GitHub for a code right now: each holds a place among the pending, so starts at once cannot pass the cap. */
const starting = resolveGlobalMap<string, true>(Symbol.for("player-one.copilot-device-sign-ins.starting"));

function view(session: Session): CopilotSignInView {
  return {
    sessionId: session.sessionId,
    status: session.status,
    userCode: session.userCode,
    verificationUri: session.verificationUri,
    expiresAt: session.expiresAt,
    ...(session.profileId ? { profileId: session.profileId } : {}),
    ...(session.error ? { error: session.error } : {}),
  };
}

function prune(now: number): void {
  for (const [id, session] of sessions) {
    if (session.status !== "pending" && now - (session.finishedAt ?? session.expiresAt) > FINISHED_KEPT_MS) {
      sessions.delete(id);
    }
  }
}

function finish(
  session: Session,
  status: Exclude<CopilotSignInStatus, "pending">,
  at: number,
  extra: { profileId?: string; error?: string },
) {
  session.status = status;
  session.finishedAt = at;
  // The device code is spent or dead: nothing keeps it.
  session.deviceCode = "";
  if (extra.profileId) {
    session.profileId = extra.profileId;
  }
  if (extra.error) {
    session.error = extra.error;
  }
}

const EXPIRED_WORDS = "The code expired before it was entered on GitHub. Start the sign-in again.";

/** What a person is told about a sign-in GitHub ended without tokens. */
function endedWords(status: "denied" | "expired" | "failed", code: string): string {
  if (status === "denied") {
    return "The sign-in was declined on GitHub.";
  }
  if (status === "expired") {
    return EXPIRED_WORDS;
  }
  return code === "no_refresh_token"
    ? "GitHub gave a sign-in that Arc cannot renew, so it was not kept. Connect with a GitHub token instead."
    : `GitHub did not finish the sign-in (${code}). Start it again.`;
}

async function step(sessionId: string, deps: CopilotSignInDeps, log?: Logger): Promise<void> {
  const session = sessions.get(sessionId);
  if (!session || session.status !== "pending" || session.polling) {
    return;
  }
  if (deps.now() >= session.expiresAt) {
    finish(session, "expired", deps.now(), { error: EXPIRED_WORDS });
    return;
  }
  session.polling = true;
  try {
    const answer = await deps.poll(session.deviceCode);
    if (answer.status === "pending" || answer.status === "slow_down") {
      if (answer.status === "slow_down") {
        session.intervalMs += SLOW_DOWN_STEP_MS;
      }
      deps.schedule(() => void step(sessionId, deps, log), session.intervalMs);
      return;
    }
    if (answer.status !== "done") {
      finish(session, answer.status, deps.now(), { error: endedWords(answer.status, answer.code) });
      return;
    }
    const result = await deps.complete({
      tokens: answer.tokens, // secret-scan-ok: runtime value, no literal
      ...(session.originProfileId ? { originProfileId: session.originProfileId } : {}),
      ...(log ? { log } : {}),
    });
    if (result.ok) {
      finish(session, "done", deps.now(), { profileId: result.profileId });
    } else {
      finish(session, "failed", deps.now(), {
        error: result.error,
        ...(result.wroteProfileId ? { profileId: result.wroteProfileId } : {}),
      });
    }
  } catch {
    finish(session, "failed", deps.now(), {
      error: "Arc hit an internal error finishing the sign-in. Start it again.",
    });
  } finally {
    session.polling = false;
  }
}

/**
 * Starts a sign-in: GitHub's code for the person to enter, and a session id to read its state by. Refused while
 * `MAX_PENDING_COPILOT_SIGN_INS` already wait.
 */
export async function startCopilotSignIn(params: {
  originProfileId?: string;
  log?: Logger;
  deps: CopilotSignInDeps;
}): Promise<{ ok: true; signIn: CopilotSignInView } | { ok: false; error: string }> {
  const { deps } = params;
  const now = deps.now();
  prune(now);
  const pending = [...sessions.values()].filter((session) => session.status === "pending").length;
  if (pending + starting.size >= MAX_PENDING_COPILOT_SIGN_INS) {
    return {
      ok: false,
      error:
        "Sign-ins with GitHub are already waiting for a code to be entered: finish one, or wait for them to expire.",
    };
  }
  const sessionId = newOAuthSessionId(now);
  starting.set(sessionId, true);
  let requested: CopilotDeviceCodeRequest;
  try {
    requested = await deps.requestCode();
  } finally {
    starting.delete(sessionId);
  }
  if (!requested.ok) {
    return { ok: false, error: `${requested.message}. Try again in a moment, or paste a GitHub token instead.` };
  }
  const { code } = requested;
  const session: Session = {
    sessionId,
    status: "pending",
    userCode: code.userCode,
    verificationUri: code.verificationUri,
    expiresAt: now + code.expiresInMs,
    deviceCode: code.deviceCode,
    intervalMs: code.intervalMs,
    polling: false,
    ...(params.originProfileId ? { originProfileId: params.originProfileId } : {}),
  };
  sessions.set(session.sessionId, session);
  deps.schedule(() => void step(session.sessionId, deps, params.log), session.intervalMs);
  return { ok: true, signIn: view(session) };
}

/** A sign-in's state by its id, or undefined for an id this gateway did not issue or no longer holds. */
export function copilotSignInStatus(sessionId: string, now: number = Date.now()): CopilotSignInView | undefined {
  prune(now);
  const session = sessions.get(sessionId);
  return session ? view(session) : undefined;
}

/** The production dependencies: GitHub itself, a real clock and timers that never hold the process open. */
export function liveCopilotSignInDeps(complete: CopilotSignInDeps["complete"]): CopilotSignInDeps {
  return {
    requestCode: () => requestCopilotDeviceCode(),
    poll: (deviceCode) => pollCopilotDeviceToken({ deviceCode }),
    complete,
    now: Date.now,
    schedule: (run, ms) => {
      setTimeout(run, ms).unref?.();
    },
  };
}

/** For tests: forget every sign-in. */
export function clearCopilotSignInsForTests(): void {
  sessions.clear();
  starting.clear();
}
