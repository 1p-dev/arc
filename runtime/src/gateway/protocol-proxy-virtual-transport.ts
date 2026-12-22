import type { IncomingMessage } from "node:http";
import type { ResolvedVirtualTransport } from "../agents/providers/outbound-transport.js";
import type { Refusal } from "./harness-pool/limit-signal.js";

/**
 * Shared virtual-account (`profile.via`) transport helpers for the
 * endpoint-routed protocol proxies (`/proxy/anthropic`, `/proxy/responses`).
 */

export const VIRTUAL_TRANSPORT_ERROR_HEADER = "x-arc-virtual-transport-error";

const DEFAULT_ANTHROPIC_VERSION = "2023-06-01";
/**
 * A client's own identity headers. CLIProxyAPI reads them to decide whether a request is native Claude Code, and
 * leaves a native request uncloaked. Only an Arc harness's key may make that claim, so they go upstream only for one.
 */
const VIRTUAL_ANTHROPIC_HARNESS_IDENTITY_HEADERS = new Set(["user-agent", "x-app"]);
const VIRTUAL_ANTHROPIC_HARNESS_IDENTITY_PREFIX = "x-stainless-";

function isForwardedVirtualAnthropicHeader(lower: string, harnessKey: boolean): boolean {
  if (lower.startsWith("anthropic-")) {
    return true;
  }
  return (
    harnessKey &&
    (VIRTUAL_ANTHROPIC_HARNESS_IDENTITY_HEADERS.has(lower) ||
      lower.startsWith(VIRTUAL_ANTHROPIC_HARNESS_IDENTITY_PREFIX))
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
 * Build upstream headers for a virtual Anthropic attempt: forwards caller `anthropic-*` headers, strips caller
 * credentials, skips direct Anthropic OAuth bearer hooks, and applies `transport.headers` (`x-api-key`) last.
 *
 * `user-agent`, `x-app` and `x-stainless-*` go too, but only when `caller.harnessKey` is set: the request's key is an
 * Arc harness session's key, as the key's own seat row says (`harness-pool/caller.ts`), never anything the request
 * sends. Any other key's are stripped, so the router sees them only for a harness key.
 */
export function buildVirtualAnthropicHeaders(
  req: IncomingMessage,
  transport: ResolvedVirtualTransport,
  caller: { harnessKey: boolean },
): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: typeof req.headers.accept === "string" ? req.headers.accept : "application/json",
    "anthropic-dangerous-direct-browser-access": "true",
  };
  for (const [name, value] of Object.entries(req.headers)) {
    const lower = name.toLowerCase();
    if (!isForwardedVirtualAnthropicHeader(lower, caller.harnessKey) || value === undefined) {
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
