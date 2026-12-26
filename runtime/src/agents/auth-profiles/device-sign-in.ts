import type {
  ProviderDeviceCodeRequest,
  ProviderDeviceSignIn,
  ProviderDeviceSignInMessages,
  ProviderDeviceTokenPoll,
  ProviderDeviceUserTokens,
} from "../../plugins/types.js";
import { resolveGlobalMap } from "../../shared/global-singleton.js";
import type { Logger } from "./account-identity.js";
import type { OAuthConnectResult } from "./oauth-connect-common.js";
import { newOAuthSessionId } from "./oauth-start.js";

/**
 * Generic OAuth device-code sign-in state machine, one sign-in at a time per
 * session id. Starting one asks the provider plugin's `deviceSignIn` hook for a
 * device/user code and keeps the device code here; the gateway then polls the
 * provider by itself, no faster than the provider allows, until the person
 * approves, declines or the code expires, and persists the account when they
 * approve. A page or an agent reads only the sign-in's state by its id: nothing
 * a caller sends reaches the provider, and the device code never leaves the
 * gateway.
 *
 * Each sign-in belongs to who started it (its starter: the operator, or one
 * agent's chat): a starter has its own cap of pending sign-ins, under one for
 * all, and reads only its own sign-ins' state; the operator reads any.
 */

/** The starter every connection of the operator's own is: the Accounts page, the command line. */
export const OPERATOR_SIGN_IN_STARTER = "operator";

export type DeviceSignInStatus = "pending" | "done" | "denied" | "expired" | "failed";

/** What a page or an agent is told about a sign-in: never its device code. */
export type DeviceSignInView = {
  sessionId: string;
  status: DeviceSignInStatus;
  userCode: string;
  verificationUri: string;
  expiresAt: number;
  profileId?: string;
  /** The external login the account was signed in as, once done. */
  login?: string;
  error?: string;
  /** True when the provider stayed off after a non-operator sign-in. */
  providerStayedOff?: boolean;
  /** True when a standing disable on this account stayed in place after a non-operator sign-in. */
  accountStayedOff?: boolean;
  /** Non-blocking approval card id raised to ask the operator to turn it back on. */
  turnOnApprovalId?: string;
  /** Reason no approval card could be raised when something stayed off. */
  turnOnCardError?: string;
};

/** How a finished sign-in's store answered: the connect's outcome and optional external login. */
export type DeviceSignInOutcome = OAuthConnectResult & {
  login?: string;
  providerStayedOff?: boolean;
  accountStayedOff?: boolean;
  turnOnApprovalId?: string;
  turnOnCardError?: string;
};

type Session = DeviceSignInView & {
  provider: string;
  starter: string;
  deviceCode: string;
  intervalMs: number;
  slowDownStepMs: number;
  messages?: ProviderDeviceSignInMessages;
  polling: boolean;
  originProfileId?: string;
  /** When it ended, for how long its state stays readable. */
  finishedAt?: number;
};

export type DeviceSignInDeps = {
  requestCode: () => Promise<ProviderDeviceCodeRequest>;
  poll: (deviceCode: string) => Promise<ProviderDeviceTokenPoll>;
  /** Proves the token with the provider and stores the account; the sign-in's outcome. */
  complete: (params: {
    tokens: ProviderDeviceUserTokens; // secret-scan-ok: a type, no value
    originProfileId?: string;
    log?: Logger;
  }) => Promise<DeviceSignInOutcome>;
  slowDownStepMs?: number;
  messages?: ProviderDeviceSignInMessages;
  now: () => number;
  schedule: (run: () => void, ms: number) => void;
  /** Told once when a sign-in ends, however it ends. */
  onEnd?: (view: DeviceSignInView, starter: string) => void;
};

/** At most this many of one starter's sign-ins wait at once: each holds a code polled every few seconds. */
export const MAX_PENDING_DEVICE_SIGN_INS = 3;
/** And at most this many in all, whoever started them. */
export const MAX_PENDING_DEVICE_SIGN_INS_IN_ALL = 10;
/** Default slow_down backoff increment per RFC 8628 section 3.5. */
const DEFAULT_SLOW_DOWN_STEP_MS = 5_000;
/** A finished sign-in's state stays readable this long, then goes. */
const FINISHED_KEPT_MS = 10 * 60_000;

const sessions = resolveGlobalMap<string, Session>(Symbol.for("player-one.provider-device-sign-ins"));
/**
 * Starts asking a provider for a code right now, with their starters: each
 * holds a place among the pending, so concurrent starts cannot pass a cap.
 */
const starting = resolveGlobalMap<string, string>(Symbol.for("player-one.provider-device-sign-ins.starting"));

function view(session: Session): DeviceSignInView {
  return {
    sessionId: session.sessionId,
    status: session.status,
    userCode: session.userCode,
    verificationUri: session.verificationUri,
    expiresAt: session.expiresAt,
    ...(session.profileId ? { profileId: session.profileId } : {}),
    ...(session.login ? { login: session.login } : {}),
    ...(session.error ? { error: session.error } : {}),
    ...(session.providerStayedOff ? { providerStayedOff: true } : {}),
    ...(session.accountStayedOff ? { accountStayedOff: true } : {}),
    ...(session.turnOnApprovalId ? { turnOnApprovalId: session.turnOnApprovalId } : {}),
    ...(session.turnOnCardError ? { turnOnCardError: session.turnOnCardError } : {}),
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
  status: Exclude<DeviceSignInStatus, "pending">,
  deps: Pick<DeviceSignInDeps, "now" | "onEnd">,
  extra: {
    profileId?: string;
    login?: string;
    error?: string;
    providerStayedOff?: boolean;
    accountStayedOff?: boolean;
    turnOnApprovalId?: string;
    turnOnCardError?: string;
  },
) {
  session.status = status;
  session.finishedAt = deps.now();
  // The device code is spent or dead: nothing keeps it.
  session.deviceCode = "";
  if (extra.profileId) {
    session.profileId = extra.profileId;
  }
  if (extra.login) {
    session.login = extra.login;
  }
  if (extra.error) {
    session.error = extra.error;
  }
  if (extra.providerStayedOff) {
    session.providerStayedOff = true;
  }
  if (extra.accountStayedOff) {
    session.accountStayedOff = true;
  }
  if (extra.turnOnApprovalId) {
    session.turnOnApprovalId = extra.turnOnApprovalId;
  }
  if (extra.turnOnCardError) {
    session.turnOnCardError = extra.turnOnCardError;
  }
  try {
    deps.onEnd?.(view(session), session.starter);
  } catch {
    // The sign-in's own state is what a reader trusts; a listener that throws changes nothing.
  }
}

const DEFAULT_EXPIRED_WORDS = "The sign-in code expired before it was approved. Start the sign-in again.";

/** What a person is told about a sign-in the provider ended without tokens. */
function endedWords(
  status: "denied" | "expired" | "failed",
  code: string,
  messages?: ProviderDeviceSignInMessages,
): string {
  if (status === "denied") {
    return messages?.denied ?? "The sign-in was declined.";
  }
  if (status === "expired") {
    return messages?.expired ?? DEFAULT_EXPIRED_WORDS;
  }
  return messages?.failed
    ? messages.failed(code)
    : `The provider did not finish the sign-in (${code}). Start it again.`;
}

async function step(sessionId: string, deps: DeviceSignInDeps, log?: Logger): Promise<void> {
  const session = sessions.get(sessionId);
  if (!session || session.status !== "pending" || session.polling) {
    return;
  }
  if (deps.now() >= session.expiresAt) {
    finish(session, "expired", deps, { error: session.messages?.expired ?? DEFAULT_EXPIRED_WORDS });
    return;
  }
  session.polling = true;
  try {
    const answer = await deps.poll(session.deviceCode);
    if (answer.status === "pending" || answer.status === "slow_down") {
      if (answer.status === "slow_down") {
        session.intervalMs += session.slowDownStepMs;
      }
      deps.schedule(() => void step(sessionId, deps, log), session.intervalMs);
      return;
    }
    if (answer.status !== "done") {
      finish(session, answer.status, deps, { error: endedWords(answer.status, answer.code, session.messages) });
      return;
    }
    const result = await deps.complete({
      tokens: answer.tokens, // secret-scan-ok: runtime value, no literal
      ...(session.originProfileId ? { originProfileId: session.originProfileId } : {}),
      ...(log ? { log } : {}),
    });
    if (result.ok) {
      finish(session, "done", deps, {
        profileId: result.profileId,
        ...(result.login ? { login: result.login } : {}),
        ...(result.providerStayedOff ? { providerStayedOff: true } : {}),
        ...(result.accountStayedOff ? { accountStayedOff: true } : {}),
        ...(result.turnOnApprovalId ? { turnOnApprovalId: result.turnOnApprovalId } : {}),
        ...(result.turnOnCardError ? { turnOnCardError: result.turnOnCardError } : {}),
      });
    } else {
      finish(session, "failed", deps, {
        error: result.error,
        ...(result.wroteProfileId ? { profileId: result.wroteProfileId } : {}),
      });
    }
  } catch {
    finish(session, "failed", deps, {
      error: "Arc hit an internal error finishing the sign-in. Start it again.",
    });
  } finally {
    session.polling = false;
  }
}

/** How many sign-ins wait, or are being started, for one starter and in all. */
function waiting(starter: string): { mine: number; all: number } {
  const owners = [
    ...[...sessions.values()].filter((session) => session.status === "pending").map((session) => session.starter),
    ...starting.values(),
  ];
  return { mine: owners.filter((owner) => owner === starter).length, all: owners.length };
}

/**
 * Starts a device sign-in for `provider` and `starter`: returns the user code
 * and verification URI plus a session id to poll its status by.
 * Refused while `MAX_PENDING_DEVICE_SIGN_INS` of the starter's own wait, or
 * `MAX_PENDING_DEVICE_SIGN_INS_IN_ALL` in all.
 */
export async function startDeviceSignIn(params: {
  provider: string;
  starter: string;
  originProfileId?: string;
  log?: Logger;
  deps: DeviceSignInDeps;
}): Promise<{ ok: true; signIn: DeviceSignInView } | { ok: false; error: string }> {
  const { deps, provider, starter } = params;
  const now = deps.now();
  prune(now);
  const count = waiting(starter);
  if (count.mine >= MAX_PENDING_DEVICE_SIGN_INS || count.all >= MAX_PENDING_DEVICE_SIGN_INS_IN_ALL) {
    return {
      ok: false,
      error:
        deps.messages?.busy ??
        "Sign-ins are already waiting for a code to be entered: finish one, or wait for them to expire.",
    };
  }
  const sessionId = newOAuthSessionId(now);
  starting.set(sessionId, starter);
  let requested: ProviderDeviceCodeRequest;
  try {
    requested = await deps.requestCode();
  } finally {
    starting.delete(sessionId);
  }
  if (!requested.ok) {
    return {
      ok: false,
      error: deps.messages?.requestFailed
        ? deps.messages.requestFailed(requested.message)
        : `${requested.message}. Try again in a moment.`,
    };
  }
  const { code } = requested;
  const session: Session = {
    sessionId,
    provider,
    starter,
    status: "pending",
    userCode: code.userCode,
    verificationUri: code.verificationUri,
    expiresAt: now + code.expiresInMs,
    deviceCode: code.deviceCode,
    intervalMs: code.intervalMs,
    slowDownStepMs: deps.slowDownStepMs ?? DEFAULT_SLOW_DOWN_STEP_MS,
    ...(deps.messages ? { messages: deps.messages } : {}),
    polling: false,
    ...(params.originProfileId ? { originProfileId: params.originProfileId } : {}),
  };
  sessions.set(session.sessionId, session);
  deps.schedule(() => void step(session.sessionId, deps, params.log), session.intervalMs);
  return { ok: true, signIn: view(session) };
}

/**
 * A sign-in's state by its id, for its own starter or the operator; undefined for
 * an id this gateway did not issue, no longer holds, or that another starter's
 * sign-in holds.
 */
export function deviceSignInStatus(
  sessionId: string,
  reader: string,
  now: number = Date.now(),
): DeviceSignInView | undefined {
  prune(now);
  const session = sessions.get(sessionId);
  if (!session || (reader !== OPERATOR_SIGN_IN_STARTER && reader !== session.starter)) {
    return undefined;
  }
  return view(session);
}

/** The production dependencies over a provider plugin's `deviceSignIn` hook. */
export function liveDeviceSignInDeps(
  deviceSignIn: ProviderDeviceSignIn,
  complete: DeviceSignInDeps["complete"],
  onEnd?: DeviceSignInDeps["onEnd"],
): DeviceSignInDeps {
  return {
    requestCode: () => deviceSignIn.requestCode(),
    poll: (deviceCode) => deviceSignIn.poll(deviceCode),
    complete,
    ...(deviceSignIn.slowDownStepMs !== undefined ? { slowDownStepMs: deviceSignIn.slowDownStepMs } : {}),
    ...(deviceSignIn.messages ? { messages: deviceSignIn.messages } : {}),
    ...(onEnd ? { onEnd } : {}),
    now: Date.now,
    schedule: (run, ms) => {
      setTimeout(run, ms).unref?.();
    },
  };
}

/** For tests: forget every sign-in. */
export function clearDeviceSignInsForTests(): void {
  sessions.clear();
  starting.clear();
}
