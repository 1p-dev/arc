import type { SsrFPolicy } from "../infra/net/ssrf.js";
import { buildRemoteBaseUrlPolicy } from "./remote-http.js";

/**
 * The key and endpoint memory search embeds with: a provider's connection, as
 * the provider access seam hands it over (agents/providers/provider-access.ts).
 * Memory keeps no key, endpoint or header setting of its own (retired
 * 2026-11-12, plan one-provider-connection phase 1).
 */
export type EmbeddingConnection = { apiKey: string; baseUrl: string };

/** A remote embedding client that sends the connection's key as a bearer token, held to the connection's own host. */
export function remoteEmbeddingBearerClient(connection: EmbeddingConnection): {
  baseUrl: string;
  headers: Record<string, string>;
  ssrfPolicy?: SsrFPolicy;
} {
  const baseUrl = connection.baseUrl.trim();
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${connection.apiKey}`,
  };
  return { baseUrl, headers, ssrfPolicy: buildRemoteBaseUrlPolicy(baseUrl) };
}
