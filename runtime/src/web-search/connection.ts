import { getKnownProvider } from "../agents/providers/known-providers.js";
import {
  type ProviderAccessDeps,
  type ProviderAccessReason,
  productionProviderAccessDeps,
  resolveProviderAccess,
} from "../agents/providers/provider-access.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { WebSearchConnection } from "../plugins/types.js";

/**
 * A web tool's key and endpoint come from its provider's connection, and from
 * nothing else (operator, 2026-11-12: "providers are providers"; plan
 * one-provider-connection, phase 4). This is the one place web search, web
 * fetch's Firecrawl step and the Tavily and Firecrawl tools ask the provider
 * access seam, and the one place a missing connection becomes the answer the
 * agent reads: the seam's reason as a value, with a plain sentence that names
 * the provider and the Providers page. A missing connection is an answer,
 * never a throw.
 */

/** The error code a tool's answer carries for each reason, so a caller reads a value, never the sentence. */
const UNAVAILABLE_CODES: Record<ProviderAccessReason, string> = {
  "not-connected": "provider_not_connected",
  "switched-off": "provider_switched_off",
  unavailable: "provider_unavailable",
  "needs-api-key": "provider_needs_api_key",
};

/** The provider's name on the Providers page, else its id. */
export function connectionProviderName(provider: string): string {
  return getKnownProvider(provider)?.displayName ?? provider;
}

/** The plain sentence for an agent or an operator: what is missing and where to fix it. */
export function describeConnectionUnavailable(provider: string, reason: ProviderAccessReason): string {
  const name = connectionProviderName(provider);
  switch (reason) {
    case "not-connected":
      return `${name} is not connected. Connect ${name} on the Providers page (Settings, Providers).`;
    case "switched-off":
      return `${name} is switched off on the Providers page. Switch it on there (Settings, Providers).`;
    case "unavailable":
      return `${name} has no account that can serve right now. Check its accounts on the Providers page (Settings, Providers).`;
    case "needs-api-key":
      return `${name} is connected by a sign-in, and this needs an API key. Add an API key to ${name} on the Providers page (Settings, Providers).`;
  }
}

/** A web tool's answer when its provider's connection cannot serve: the reason as a value, and the sentence. */
export function connectionUnavailableResult(params: {
  /** The tool as the agent knows it, such as `web_search (brave)` or `tavily_extract`. */
  tool: string;
  provider: string;
  reason: ProviderAccessReason;
}): Record<string, unknown> {
  return {
    error: UNAVAILABLE_CODES[params.reason],
    provider: params.provider,
    reason: params.reason,
    message: `${params.tool} cannot run: ${describeConnectionUnavailable(params.provider, params.reason)}`,
  };
}

export type WebToolConnection =
  | { ok: true; connection: WebSearchConnection }
  | { ok: false; reason: ProviderAccessReason; result: Record<string, unknown> };

/**
 * The key and endpoint `provider`'s connection gives a web tool, or the answer
 * the tool returns instead. Read when the tool runs, so a provider connected a
 * moment ago serves the next call.
 */
export async function resolveWebToolConnection(
  params: { tool: string; provider: string; config?: PlayerOneConfig },
  deps: ProviderAccessDeps = productionProviderAccessDeps,
): Promise<WebToolConnection> {
  const access = await resolveProviderAccess({ provider: params.provider, cfg: params.config }, deps);
  if (!access.ok) {
    return {
      ok: false,
      reason: access.reason,
      result: connectionUnavailableResult({ tool: params.tool, provider: access.provider, reason: access.reason }),
    };
  }
  return { ok: true, connection: { apiKey: access.apiKey, ...(access.baseUrl ? { baseUrl: access.baseUrl } : {}) } }; // secret-scan-ok: the seam's key passed on, no literal
}

/** The endpoint a call goes to: the connection's, else the provider's own default. Never a configured one. */
export function connectionEndpoint(connection: WebSearchConnection, fallback: string): string {
  return (connection.baseUrl?.trim() || fallback).replace(/\/+$/, "");
}
