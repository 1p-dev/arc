import type { IncomingMessage } from "node:http";
import type { Api, Model } from "@earendil-works/pi-ai";
import { applyAccountPlanCost, type AccountPlanStoreSource } from "../agents/account-plan-cost.js";
import type { ResolvedVirtualTransport } from "../agents/providers/outbound-transport.js";
import type { Refusal } from "./harness-pool/limit-signal.js";
import { isGeminiModelId, type GeminiMethod } from "./protocol-proxy-google-wire.js";

/**
 * Prices a wire model for the account that actually served the call, starting from `unpricedCost`
 * when `applyAccountPlanCost` previously zeroed `model.cost` for another account.
 */
export function priceProtocolProxyModel<T extends Model<Api>>(
  model: T,
  profileId: string | undefined,
  source: AccountPlanStoreSource,
  unpricedCost?: Model<Api>["cost"],
): T {
  const base = unpricedCost ? { ...model, cost: unpricedCost } : model;
  return applyAccountPlanCost(base, { profileId }, source);
}

/**
 * Shared virtual-account (`profile.via`) transport helpers for the three
 * endpoint-routed protocol proxies (`/proxy/anthropic`, `/proxy/responses`, `/proxy/google`).
 */

export const VIRTUAL_TRANSPORT_ERROR_HEADER = "x-arc-virtual-transport-error";

const DEFAULT_ANTHROPIC_VERSION = "2023-06-01";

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
 * Build upstream headers for a virtual Anthropic attempt: forwards caller `anthropic-*`
 * headers, strips caller credentials, skips direct Anthropic OAuth bearer hooks, and
 * applies `transport.headers` (`x-api-key`) last.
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
    if (!lower.startsWith("anthropic-") || value === undefined) {
      continue;
    }
    headers[lower] = Array.isArray(value) ? value.join(",") : value;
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

/**
 * Build and same-origin-verify the Gemini upstream URL for a virtual account:
 * `<baseUrl>/models/<prefix>/<wireId>:<method>` (plus `?alt=sse` for streaming).
 */
export function buildVirtualGoogleUrl(baseUrl: string, wireModelId: string, method: GeminiMethod): string | undefined {
  const trimmed = baseUrl.trim().replace(/\/+$/u, "");
  const slash = wireModelId.indexOf("/");
  if (slash <= 0) {
    return undefined;
  }
  const prefix = wireModelId.slice(0, slash);
  const rawModel = wireModelId.slice(slash + 1);
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/iu.test(prefix) || !isGeminiModelId(rawModel)) {
    return undefined;
  }
  let base: URL;
  try {
    base = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (
    (base.protocol !== "https:" && base.protocol !== "http:") ||
    base.username ||
    base.password ||
    base.search ||
    base.hash
  ) {
    return undefined;
  }
  const basePath = base.pathname.replace(/\/+$/u, "");
  const expectedPath = `${basePath}/models/${prefix}/${rawModel}:${method}`;
  const url = new URL(`${base.origin}${expectedPath}`);
  if (method === "streamGenerateContent") {
    url.searchParams.set("alt", "sse");
  }
  return url.origin === base.origin && url.pathname === expectedPath ? url.toString() : undefined;
}

/** Build upstream headers for a virtual Gemini attempt using `transport.headers` (`x-goog-api-key`). */
export function buildVirtualGoogleHeaders(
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
