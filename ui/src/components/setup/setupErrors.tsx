/* eslint-disable react-refresh/only-export-components */
import { Info, TriangleAlert } from "lucide-react";
import { EasyAuthHttpError, EasyAuthNetworkError } from "@/gateway/easyAuthApi";

export interface ErrorInfo {
  title: string;
  description: string;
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

export function getErrorInfo(error: unknown): ErrorInfo {
  if (error instanceof EasyAuthHttpError) {
    return getHttpErrorInfo(error);
  }
  if (error instanceof EasyAuthNetworkError) {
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

function getHttpErrorInfo(err: EasyAuthHttpError): ErrorInfo {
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
        "The token doesn't match what the runtime expects. Open Settings → Runtime and paste the correct token (the operator who set up this dashboard can share it). Or click 'Login again' to start over.",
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
    <div
      className={`flex items-start gap-3 rounded-xl border px-4 py-3.5 text-left ${
        isInfo
          ? "border-amber-300/50 bg-amber-50/70 dark:border-amber-400/20 dark:bg-amber-400/10"
          : "border-destructive/20 bg-destructive/10"
      }`}
    >
      <div
        className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${
          isInfo
            ? "bg-amber-400/15 text-amber-600 dark:text-amber-400"
            : "bg-destructive/15 text-destructive"
        }`}
      >
        <Icon className="h-4 w-4" />
      </div>
      <div className="space-y-1 min-w-0">
        <p
          className={`text-sm font-semibold ${
            isInfo ? "text-amber-700 dark:text-amber-300" : "text-destructive"
          }`}
        >
          {info.title}
        </p>
        <p className="text-sm leading-relaxed text-muted-foreground">{info.description}</p>
      </div>
    </div>
  );
}

export function ErrorDetail({ error }: { error: unknown }) {
  return <ErrorInfoBox info={getErrorInfo(error)} />;
}
