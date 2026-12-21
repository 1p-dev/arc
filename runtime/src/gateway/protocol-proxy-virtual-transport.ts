import type { IncomingMessage } from "node:http";
import type { ResolvedVirtualTransport } from "../agents/providers/outbound-transport.js";
import type { Refusal } from "./harness-pool/limit-signal.js";

/**
 * Shared virtual-account (`profile.via`) transport helpers for the
 * endpoint-routed protocol proxies (`/proxy/anthropic`, `/proxy/responses`).
 */

export const VIRTUAL_TRANSPORT_ERROR_HEADER = "x-arc-virtual-transport-error";

const DEFAULT_ANTHROPIC_VERSION = "2023-06-01";
const VIRTUAL_ANTHROPIC_FORWARDED_HEADERS = new Set(["user-agent", "x-app"]);
const VIRTUAL_ANTHROPIC_FORWARDED_PREFIXES = ["anthropic-", "x-stainless-"] as const;

function isForwardedVirtualAnthropicHeader(lower: string): boolean {
  return (
    VIRTUAL_ANTHROPIC_FORWARDED_HEADERS.has(lower) ||
    VIRTUAL_ANTHROPIC_FORWARDED_PREFIXES.some((prefix) => lower.startsWith(prefix))
  );
}

/**
 * Build a refusal representing a pre-response transport/network failure on a virtual-account
 * attempt so `attemptAccounts` classifies it via `adapter.classifyError({ networkError: true })`,
 * triggers the 20-second `connectionHealth` hold, and fails over immediately without cooling siblings.
 */
export function virtualTransportNetworkRefusal(error: unknown): Refusal {
  const detail = error instanceof Error ? error.message : String(error);
  return {
    status: 503,
    headers: new Headers({
      "content-type": "application/json",
      [VIRTUAL_TRANSPORT_ERROR_HEADER]: "1",
    }),
    body: JSON.stringify({
      error: {
        type: "api_error",
        message: detail || "Virtual account router connection unreachable.",
      },
    }),
  };
}

/** True when a refusal came from a pre-response transport/network failure on a virtual account. */
export function isVirtualTransportNetworkRefusal(refusal: Refusal): boolean {
  return refusal.headers.get(VIRTUAL_TRANSPORT_ERROR_HEADER) === "1";
}

function sameOriginUrl(baseUrl: string, targetUrl: string): string | undefined {
  try {
    const base = new URL(baseUrl);
    const target = new URL(targetUrl);
    if (
      (base.protocol !== "http:" && base.protocol !== "https:") ||
      base.username ||
      base.password ||
      target.origin !== base.origin
    ) {
      return undefined;
    }
    return target.toString();
  } catch {
    return undefined;
  }
}

/** Build and same-origin-verify the Anthropic Messages or count_tokens URL for a virtual account. */
export function buildVirtualAnthropicUrl(baseUrl: string, route: "messages" | "count_tokens"): string | undefined {
  const path = route === "messages" ? "/v1/messages" : "/v1/messages/count_tokens";
  const trimmed = baseUrl.trim().replace(/\/+$/u, "");
  return sameOriginUrl(trimmed, `${trimmed}${path}`);
}

/**
 * Build upstream headers for a virtual Anthropic attempt: forwards caller `anthropic-*`,
 * `user-agent`, `x-app`, and `x-stainless-*` headers (so routers such as CLIProxyAPI
 * recognize native Claude Code harness traffic without cloaking), strips caller credentials,
 * skips direct Anthropic OAuth bearer hooks, and applies `transport.headers` (`x-api-key`) last.
 */
export function buildVirtualAnthropicHeaders(
  req: IncomingMessage,
  transport: ResolvedVirtualTransport,
): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: typeof req.headers.accept === "string" ? req.headers.accept : "application/json",
    "anthropic-dangerous-direct-browser-access": "true",
  };
  for (const [name, value] of Object.entries(req.headers)) {
    const lower = name.toLowerCase();
    if (!isForwardedVirtualAnthropicHeader(lower) || value === undefined) {
      continue;
    }
    const joined = Array.isArray(value) ? value.join(",") : value;
    if (!joined.trim()) {
      continue;
    }
    headers[lower] = joined;
  }
  if (!headers["anthropic-version"]) {
    headers["anthropic-version"] = DEFAULT_ANTHROPIC_VERSION;
  }
  for (const [name, value] of Object.entries(transport.headers)) {
    headers[name.toLowerCase()] = value;
  }
  return headers;
}

/** Build and same-origin-verify the OpenAI Responses URL for a virtual account. */
export function buildVirtualResponsesUrl(baseUrl: string): string | undefined {
  const trimmed = baseUrl.trim().replace(/\/+$/u, "");
  return sameOriginUrl(trimmed, `${trimmed}/responses`);
}

/**
 * Build upstream headers for a virtual Responses attempt: skips direct Codex OAuth
 * `deriveCodexAccountId` hooks and applies `transport.headers` (`Authorization: Bearer ...`).
 */
export function buildVirtualResponsesHeaders(
  streaming: boolean,
  transport: ResolvedVirtualTransport,
): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: streaming ? "text/event-stream" : "application/json",
  };
  for (const [name, value] of Object.entries(transport.headers)) {
    headers[name.toLowerCase()] = value;
  }
  return headers;
}
