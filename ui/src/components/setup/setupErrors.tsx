/* eslint-disable react-refresh/only-export-components */
import { SidecarHttpError, SidecarNetworkError } from "@/gateway/sidecarApi";

export interface ErrorInfo {
  title: string;
  description: string;
}

const INSTANCE_UNAVAILABLE: ErrorInfo = {
  title: "Your instance is temporarily unavailable",
  description:
    "Please wait and try again in 5 to 10 minutes, or contact support if this doesn't resolve itself.",
};

const GENERIC_SIGN_IN_FAILED: ErrorInfo = {
  title: "Couldn't sign in",
  description:
    "Something went wrong. Try again, or contact support if the problem continues.",
};

export function getErrorInfo(error: unknown): ErrorInfo {
  if (error instanceof SidecarHttpError) {
    return getHttpErrorInfo(error);
  }
  if (error instanceof SidecarNetworkError) {
    return INSTANCE_UNAVAILABLE;
  }

  const message =
    error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return getMessageInfo(message);
}

function getHttpErrorInfo(err: SidecarHttpError): ErrorInfo {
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
          "This address isn't recognised as your instance. If you're using a custom URL, double-check it; otherwise contact support.",
      };
    case 429:
      return {
        title: "Too many attempts",
        description: "You've tried to sign in too many times. Wait a minute and try again.",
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
  // gateway reports close-code 1008 with reason "unauthorized: gateway
  // token mismatch …", which the previous logic mis-attributed to a
  // generic "session expired" or worse, fell through to "temporarily
  // unavailable". Give the operator a clear, fixable message.
  if (lower.includes("token mismatch") || lower.includes("token_mismatch")) {
    return {
      title: "Wrong gateway token",
      description:
        "The token doesn't match what the gateway expects. Open Settings → Gateway and paste the correct token (the operator who set up this dashboard can share it). Or click 'Reconfigure gateway' to start over.",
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

export function ErrorDetail({ error }: { error: unknown }) {
  const info = getErrorInfo(error);
  return (
    <div className="rounded-full bg-destructive/10 border border-destructive/20 px-4 py-3 text-left space-y-2">
      <p className="text-[15px] font-medium text-destructive">{info.title}</p>
      <p className="text-[15px] leading-relaxed text-muted-foreground">{info.description}</p>
    </div>
  );
}