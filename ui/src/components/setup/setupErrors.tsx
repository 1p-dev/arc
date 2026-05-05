import { useState } from "react";
import { Check, Copy } from "lucide-react";
import { SidecarHttpError, SidecarNetworkError } from "@/gateway/sidecarApi";

export interface ErrorInfo {
  title: string;
  description: string;
  command?: string;
}

export function getErrorInfo(error: unknown): ErrorInfo {
  if (error instanceof SidecarHttpError) {
    return getSidecarHttpErrorInfo(error);
  }
  if (error instanceof SidecarNetworkError) {
    return {
      title: "Cannot reach server",
      description:
        "The browser couldn't connect to the sidecar. Check your network and verify that the server URL is correct and reachable.",
    };
  }

  const message =
    error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return getMessageInfo(message);
}

function safeServerMessage(err: SidecarHttpError): string | undefined {
  // Only trust messages that came from a parsed JSON body. err.message will
  // be the JSON-extracted text in that case, otherwise a `${status} ${text}`
  // synthesised string we don't want to echo to the user.
  if (!err.body || typeof err.body !== "object") return undefined;
  const msg = err.message?.trim();
  if (!msg) return undefined;
  // Defensive: drop anything that smells like HTML so we never leak a
  // server error page into the UI.
  if (/<[a-z!]/i.test(msg)) return undefined;
  return msg;
}

function getSidecarHttpErrorInfo(err: SidecarHttpError): ErrorInfo {
  const serverMessage = safeServerMessage(err);
  switch (err.status) {
    case 400:
      return {
        title: "Invalid request",
        description: serverMessage || "The server rejected the request. Check the form fields and try again.",
      };
    case 401:
      return {
        title: "Invalid username or password",
        description: "The credentials you entered are not valid. Check them and try again.",
      };
    case 403:
      return {
        title: "Access denied",
        description: "Your account doesn't have permission to sign in. Contact an administrator.",
      };
    case 404:
    case 405:
      return {
        title: "Server URL is not the sidecar",
        description:
          "The server replied, but doesn't expose the sign-in API at this address. Double-check that the server URL points to the sidecar.",
      };
    case 408:
      return {
        title: "Request timed out",
        description: "The sidecar took too long to respond. Try again in a moment.",
      };
    case 409:
      return {
        title: "Conflict",
        description: serverMessage || "The request conflicts with the current state of the server.",
      };
    case 422:
      return {
        title: "Invalid input",
        description: serverMessage || "The server couldn't process the supplied values.",
      };
    case 429:
      return {
        title: "Too many attempts",
        description: "You've tried to sign in too many times. Wait a minute and try again.",
      };
    case 500:
    case 502:
    case 503:
    case 504:
      return {
        title: "Server error",
        description:
          serverMessage ||
          `The sidecar returned ${err.status}${err.statusText ? ` ${err.statusText}` : ""}. It may be misconfigured or temporarily unavailable.`,
      };
    default:
      return {
        title: `Sign-in failed (${err.status})`,
        description:
          serverMessage ||
          "The server returned an unexpected response. Check that the server URL is correct.",
      };
  }
}

function getMessageInfo(message: string): ErrorInfo {
  if (!message) {
    return {
      title: "Connection error",
      description: "An unknown error occurred. Try again or check the browser console for details.",
    };
  }
  if (message.includes("origin not allowed")) {
    const origin = typeof window !== "undefined" ? window.location.origin : "https://your-origin";
    return {
      title: "Origin not allowed",
      description:
        "The gateway rejected this connection because the browser's origin is not in the allow-list. " +
        "Add your origin to the gateway config:",
      command: `openclaw config set gateway.controlUi.allowedOrigins '["${origin}"]'`,
    };
  }
  if (
    message.toLowerCase().includes("unauthorized") ||
    message.includes("401") ||
    message.toLowerCase().includes("invalid token")
  ) {
    return {
      title: "Authentication failed",
      description:
        "The gateway rejected the credentials. Check that the token or password matches the gateway config.",
    };
  }
  if (
    message.includes("ECONNREFUSED") ||
    message.includes("connect ECONNREFUSED") ||
    message.toLowerCase().includes("connection closed unexpectedly") ||
    message.toLowerCase().includes("failed to fetch")
  ) {
    return {
      title: "Gateway unreachable",
      description:
        "Could not reach the gateway. Check that the gateway is running, the URL is correct, and your network can reach it.",
    };
  }
  if (message.toLowerCase().includes("timed out") || message.toLowerCase().includes("timeout")) {
    return {
      title: "Request timed out",
      description: "The gateway didn't respond in time. Try again or check the server status.",
    };
  }
  if (message.toLowerCase().includes("challenge missing nonce")) {
    return {
      title: "Gateway protocol error",
      description: "The gateway sent a malformed handshake. Check that the gateway version is compatible with this UI.",
    };
  }
  if (message.toLowerCase().includes("device identity error")) {
    return {
      title: "Device identity error",
      description: "Couldn't generate or load this browser's device identity. Try clearing site data and signing in again.",
    };
  }
  return {
    title: "Connection error",
    description: message,
  };
}

function CopyableCommand({ command }: { command: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    navigator.clipboard.writeText(command).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  };
  return (
    <div className="relative group">
      <pre className="text-[13px] leading-relaxed bg-background/60 rounded px-3 py-2 pr-9 whitespace-pre-wrap break-all font-mono text-foreground">
        {command}
      </pre>
      <button
        onClick={copy}
        className="absolute top-1.5 right-1.5 p-1 rounded hover:bg-accent text-muted-foreground hover:text-foreground transition-colors"
        title="Copy to clipboard"
      >
        {copied ? (
          <Check className="w-3.5 h-3.5 text-green-500" />
        ) : (
          <Copy className="w-3.5 h-3.5" />
        )}
      </button>
    </div>
  );
}

export function ErrorDetail({ error }: { error: unknown }) {
  const info = getErrorInfo(error);
  return (
    <div className="rounded-lg bg-destructive/10 border border-destructive/20 px-4 py-3 text-left space-y-2">
      <p className="text-[15px] font-medium text-destructive">{info.title}</p>
      <p className="text-[15px] leading-relaxed text-muted-foreground">{info.description}</p>
      {info.command && <CopyableCommand command={info.command} />}
    </div>
  );
}
