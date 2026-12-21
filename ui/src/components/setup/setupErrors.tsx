/* eslint-disable react-refresh/only-export-components */
import type { ReactNode } from "react";
import { Info, TriangleAlert } from "lucide-react";
import { PlayerOneAuthHttpError, PlayerOneAuthNetworkError } from "@/gateway/playerOneAuthApi";
import { Notice, NoticeText, NoticeTitle } from "@/components/ui/notice";
import type { PlatformSignInErrorCode } from "@/lib/platform-sign-in";

export interface ErrorInfo {
  title: string;
  description: ReactNode;
}

/**
 * The instance cannot be reached. Nearly always an update installing or a
 * restart, so the copy says that first and keeps "unavailable" and "contact
 * support" out of the opening line (operator, 2026-09-16: softer). The
 * ten-minute cue stays so people know when waiting stops being the answer.
 */
export const INSTANCE_UNAVAILABLE: ErrorInfo = {
  title: "Your installation is briefly away",
  description:
    "This usually means an update is installing. We'll reconnect you automatically; if you're still waiting after ten minutes, let us know.",
};

/**
 * Self-hosted counterpart to {@link INSTANCE_UNAVAILABLE} and
 * {@link INSTANCE_RECONNECTING}. On a self-hosted Compose install there is no
 * hosted update running, so telling the operator "an update is installing"
 * points them the wrong way. Point at `./smoke-check.sh` in the install
 * folder, matching the Fold not-answering hint.
 */
export const SELF_HOSTED_INSTANCE_UNAVAILABLE: ErrorInfo = {
  title: "Can't reach Arc's server",
  description: (
    <>
      Arc will keep trying to connect. Run{" "}
      <code className="whitespace-nowrap font-mono text-[0.95em]">./smoke-check.sh</code> in your
      Arc install folder to see why.
    </>
  ),
};

export function resolveInstanceUnavailable(selfHosted?: boolean): ErrorInfo {
  return selfHosted ? SELF_HOSTED_INSTANCE_UNAVAILABLE : INSTANCE_UNAVAILABLE;
}

export function resolveInstanceReconnecting(selfHosted?: boolean): ErrorInfo {
  return selfHosted ? SELF_HOSTED_INSTANCE_UNAVAILABLE : INSTANCE_RECONNECTING;
}

/**
 * Shown while sign-in is retrying on its own, in place of the alarm above.
 *
 * The destructive box was telling someone whose instance was mid-restart that
 * something had gone wrong, and asking them to contact support about it. This
 * is the same situation described as what it usually is, and it pairs with
 * `tone="info"` -- nothing is broken, so it should not read like an alert.
 */
export const INSTANCE_RECONNECTING: ErrorInfo = {
  title: "Your installation may be updating, or restarting",
  description: "You'll be connected as soon as it is back online.",
};

const GENERIC_SIGN_IN_FAILED: ErrorInfo = {
  title: "Couldn't sign in",
  description:
    "Something went wrong. Try again, or contact support if the problem continues.",
};

// ---------------------------------------------------------------------------
// Sign in with Player One (private-repo/1p/plans/platform-sign-in/PLAN.md, "UI")
// ---------------------------------------------------------------------------

/** The one button on a platform-backed installation's login page. */
export const PLATFORM_SIGN_IN_BUTTON = "Sign in with Player One";

/** The button offered when the account that came back has no access here. */
export const PLATFORM_SIGN_IN_ANOTHER_ACCOUNT = "Sign in with another account";

/** The line under the heading on a platform-backed installation's login page. */
export const PLATFORM_SIGN_IN_INTRO = "Use your Player One account to open this installation.";

/** The button while the one-time code is being exchanged for a session. */
export const PLATFORM_SIGN_IN_COMPLETING = "Signing you in…";

/**
 * Inside the Sidekick panel the host signs the frame in; a redirect to the
 * auth server from inside a frame would be blocked, and must never be tried.
 */
export const PLATFORM_SIGN_IN_FROM_PANEL = "Sign in from the Sidekick panel to use this installation here.";

/**
 * The installation is set up for platform sign-in but cannot reach the auth
 * server yet. Calm, like INSTANCE_RECONNECTING: the form keeps checking, and
 * there is no password to fall back to, so the honest thing is to say so.
 */
export const PLATFORM_SIGN_IN_UNAVAILABLE: ErrorInfo = {
  title: "Sign-in is temporarily unavailable",
  description:
    "This installation cannot reach Player One right now. We'll keep checking and the button will work as soon as it can.",
};

/** The auth server signed the person in, but their account has no access to this installation. */
export const PLATFORM_ACCESS_DENIED: ErrorInfo = {
  title: "Your Player One account has no access to this instance",
  description: "Sign in with another account, or ask whoever runs this installation to add you.",
};

/** The auth server wants a fresh sign-in; nothing is wrong. */
export const PLATFORM_LOGIN_REQUIRED: ErrorInfo = {
  title: "Please sign in again",
  description: "Your Player One sign-in has ended. Sign in once more to carry on.",
};

/** The gateway did not recognise the state that came back: it expired or belongs to another browser. */
export const PLATFORM_STATE_INVALID: ErrorInfo = {
  title: "Sign-in did not complete",
  description: "The sign-in took too long or was started in another browser. Try again.",
};

/** The gateway could not finish the exchange with the auth server, or the auth server refused. */
export const PLATFORM_SIGN_IN_FAILED: ErrorInfo = {
  title: "Sign-in could not be completed",
  description: "Try again. If this keeps happening, contact support.",
};

/**
 * The copy for each code the gateway puts on `/login?error=`. Only these
 * codes are ever read off the query, so nothing from it reaches the page.
 */
export function getPlatformSignInErrorInfo(code: PlatformSignInErrorCode): ErrorInfo {
  switch (code) {
    case "access_denied":
      return PLATFORM_ACCESS_DENIED;
    case "login_required":
      return PLATFORM_LOGIN_REQUIRED;
    case "state_invalid":
      return PLATFORM_STATE_INVALID;
    case "exchange_failed":
    case "sign_in_failed":
      return PLATFORM_SIGN_IN_FAILED;
  }
}

export function getErrorInfo(error: unknown, options?: { selfHosted?: boolean }): ErrorInfo {
  const info = resolveRawErrorInfo(error);
  if (info === INSTANCE_UNAVAILABLE && options?.selfHosted) {
    return SELF_HOSTED_INSTANCE_UNAVAILABLE;
  }
  return info;
}

function resolveRawErrorInfo(error: unknown): ErrorInfo {
  if (error instanceof PlayerOneAuthHttpError) {
    return getHttpErrorInfo(error);
  }
  if (error instanceof PlayerOneAuthNetworkError) {
    return INSTANCE_UNAVAILABLE;
  }

  const message =
    error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return getMessageInfo(message);
}

/**
 * How long to wait before signing in again, from the `retryAfterSeconds` the
 * runtime sends with a refused sign-in. The wait is fifteen minutes from the
 * last wrong password, so naming a fixed "minute" sent people back too early.
 */
function describeWait(body: unknown): string {
  const seconds =
    body && typeof body === "object" ? (body as { retryAfterSeconds?: unknown }).retryAfterSeconds : undefined;
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) {
    return "Wait a few minutes and try again.";
  }
  const minutes = Math.ceil(seconds / 60);
  return minutes <= 1 ? "Wait a minute and try again." : `Wait ${minutes} minutes and try again.`;
}

function getHttpErrorInfo(err: PlayerOneAuthHttpError): ErrorInfo {
  switch (err.status) {
    case 401:
      return {
        title: "Invalid username or password",
        description: "The credentials you entered are not valid. Check them and try again.",
      };
    case 403:
      return {
        title: "Access denied",
        description:
          "Your account doesn't have permission to sign in. Contact support if you think this is wrong.",
      };
    case 404:
    case 405:
      return {
        title: "Wrong server address",
        description:
          "This address isn't recognised as your installation. If you're using a custom URL, double-check it; otherwise contact support.",
      };
    case 429:
      return {
        title: "Too many attempts",
        description: `You've tried to sign in too many times. ${describeWait(err.body)}`,
      };
    case 408:
    case 500:
    case 502:
    case 503:
    case 504:
      return INSTANCE_UNAVAILABLE;
    default:
      return GENERIC_SIGN_IN_FAILED;
  }
}

function getMessageInfo(message: string): ErrorInfo {
  if (!message) return INSTANCE_UNAVAILABLE;

  const lower = message.toLowerCase();

  // Token-specific errors before the generic "unauthorized" bucket — the
  // runtime reports close-code 1008 with reason "unauthorized: runtime
  // token mismatch …", which the previous logic mis-attributed to a
  // generic "session expired" or worse, fell through to "temporarily
  // unavailable". Give the operator a clear, fixable message.
  if (lower.includes("token mismatch") || lower.includes("token_mismatch")) {
    return {
      title: "Wrong runtime token",
      description:
        "The token doesn't match what the runtime expects. Open Admin → Runtime and paste the correct token (the operator who set up this dashboard can share it). Or click 'Login again' to start over.",
    };
  }

  if (
    lower.includes("unauthorized") ||
    message.includes("401") ||
    lower.includes("invalid token")
  ) {
    return {
      title: "Your session has expired",
      description: "Sign in again. If this keeps happening, contact support.",
    };
  }

  if (
    message.includes("ECONNREFUSED") ||
    lower.includes("connection closed unexpectedly") ||
    lower.includes("failed to fetch") ||
    lower.includes("timed out") ||
    lower.includes("timeout") ||
    lower.includes("challenge missing nonce") ||
    lower.includes("origin not allowed") ||
    lower.includes("not connected") ||
    lower.includes("connection rejected")
  ) {
    return INSTANCE_UNAVAILABLE;
  }

  if (lower.includes("device identity error")) {
    return {
      title: "Browser setup problem",
      description:
        "Try clearing site data for this page and signing in again. If this keeps happening, contact support.",
    };
  }

  return GENERIC_SIGN_IN_FAILED;
}

export type InfoBoxTone = "error" | "info";

/**
 * Presentational detail box for an already-resolved {@link ErrorInfo}.
 * `error` (default) is the destructive variant for genuine failures; `info` is
 * the calmer amber variant for reassuring "still working on it" messages (e.g.
 * an instance that's simply waking up), so they don't read as alarms.
 */
export function ErrorInfoBox({ info, tone = "error" }: { info: ErrorInfo; tone?: InfoBoxTone }) {
  const isInfo = tone === "info";
  const Icon = isInfo ? Info : TriangleAlert;
  return (
    <Notice tone={isInfo ? "warning" : "danger"} accent className="text-left">
      <Icon aria-hidden="true" />
      <NoticeTitle>{info.title}</NoticeTitle>
      <NoticeText>{info.description}</NoticeText>
    </Notice>
  );
}

export function ErrorDetail({ error, selfHosted }: { error: unknown; selfHosted?: boolean }) {
  return <ErrorInfoBox info={getErrorInfo(error, { selfHosted })} />;
}
