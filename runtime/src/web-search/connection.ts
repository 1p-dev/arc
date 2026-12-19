import { describeConnectionUnavailable } from "../agents/providers/provider-access-message.js";
import {
  type ProviderAccessDeps,
  type ProviderAccessReason,
  type ProviderAccessUse,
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
 * the provider and the Accounts page. A missing connection is an answer,
 * never a throw.
 */

/** The error code a tool's answer carries for each reason, so a caller reads a value, never the sentence. */
const UNAVAILABLE_CODES: Record<ProviderAccessReason, string> = {
  "not-connected": "provider_not_connected",
  "switched-off": "provider_switched_off",
  unavailable: "provider_unavailable",
  "needs-api-key": "provider_needs_api_key",
  "kept-out": "provider_kept_out",
  "not-for-others": "provider_not_for_others",
  "not-for-unattended": "provider_not_for_unattended",
  "only-when-picked": "provider_only_when_picked",
  "not-in-pool": "provider_not_in_pool",
};

/** A web tool's answer when its provider's connection cannot serve: the reason as a value, and the sentence. */
export function connectionUnavailableResult(params: {
  /** The tool as the agent knows it, such as `web_search (brave)` or `tavily_extract`. */
  tool: string;
  provider: string;
  reason: ProviderAccessReason;
  /** The seam's own sentence, when it has one: a turn refusal's names the refused account and its switch (T-1207). */
  message?: string;
}): Record<string, unknown> {
  return {
    error: UNAVAILABLE_CODES[params.reason],
    provider: params.provider,
    reason: params.reason,
    message: `${params.tool} cannot run: ${params.message ?? describeConnectionUnavailable(params.provider, params.reason)}`,
  };
}

export type WebToolConnection =
  | { ok: true; connection: WebSearchConnection }
  | { ok: false; reason: ProviderAccessReason; result: Record<string, unknown> };

/**
 * The key and endpoint `provider`'s connection gives a web tool, or the answer
 * the tool returns instead. Read when the tool runs, so a provider connected a
 * moment ago serves the next call. `use` is the call's kind and how it chose
 * the provider (web search names `web-search`): a key kept out of the kind is
 * passed over, and a provider the list chose by itself never runs on one.
 */
export async function resolveWebToolConnection(
  params: { tool: string; provider: string; config?: PlayerOneConfig; use?: ProviderAccessUse },
  deps: ProviderAccessDeps = productionProviderAccessDeps,
): Promise<WebToolConnection> {
  const access = await resolveProviderAccess({ ...params.use, provider: params.provider, cfg: params.config }, deps);
  if (!access.ok) {
    return {
      ok: false,
      reason: access.reason,
      result: connectionUnavailableResult({
        tool: params.tool,
        provider: access.provider,
        reason: access.reason,
        ...(access.message ? { message: access.message } : {}),
      }),
    };
  }
  return {
    ok: true,
    connection: {
      apiKey: access.apiKey, // secret-scan-ok: the seam's key passed on, no literal
      ...(access.baseUrl ? { baseUrl: access.baseUrl } : {}),
      ...(access.wireModelId ? { wireModelId: access.wireModelId } : {}),
      ...(access.fetch ? { fetch: access.fetch } : {}),
    },
  };
}

/** The endpoint a call goes to: the connection's, else the provider's own default. Never a configured one. */
export function connectionEndpoint(connection: WebSearchConnection, fallback: string): string {
  return (connection.baseUrl?.trim() || fallback).replace(/\/+$/, "");
}
