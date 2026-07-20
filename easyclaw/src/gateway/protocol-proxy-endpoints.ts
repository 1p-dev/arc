/**
 * Shared descriptor table for the native protocol proxy endpoints.
 *
 * Both the thin HTTP proxy (protocol-proxy-http.ts) and the gateway RPC
 * layer (server-methods/api-keys.ts) read this so endpoint paths, labels and
 * protocol filtering rules have exactly one source of truth.
 */

export type ProtocolProxyId = "openai" | "anthropic";

export type ProtocolProxyEndpoint = {
  id: ProtocolProxyId;
  /** Human-facing label for UI and docs. */
  label: string;
  /** URL path prefix this protocol is mounted under (SDK baseURL value). */
  basePath: string;
  /** Full path of the chat/messages completion route. */
  completionsPath: string;
  /** Full path of the model-listing route. */
  modelsPath: string;
  /**
   * CuratedModelApi values (catalog/curated-models.ts) this endpoint serves
   * natively. The endpoint speaks this wire protocol upstream and downstream.
   */
  apis: readonly string[];
  /**
   * Curated provider ids served even though their catalogue rows carry a
   * different api tag. ("openai" rows are openai-responses-tagged but remain
   * chat/completions-capable against api.openai.com.)
   */
  extraProviders: readonly string[];
  /** API key scope (api-keys-store.ts) required to call this endpoint. */
  scope: "completions";
};

export const PROTOCOL_PROXY_ENDPOINTS: readonly ProtocolProxyEndpoint[] = [
  {
    id: "openai",
    label: "OpenAI-compatible",
    basePath: "/proxy/openai/v1",
    completionsPath: "/proxy/openai/v1/chat/completions",
    modelsPath: "/proxy/openai/v1/models",
    apis: ["openai-completions"],
    extraProviders: ["openai"],
    scope: "completions",
  },
  {
    id: "anthropic",
    label: "Anthropic-compatible",
    basePath: "/proxy/anthropic/v1",
    completionsPath: "/proxy/anthropic/v1/messages",
    modelsPath: "/proxy/anthropic/v1/models",
    apis: ["anthropic-messages"],
    extraProviders: [],
    scope: "completions",
  },
] as const;

/** True when a catalogue/registry model is servable on the given endpoint. */
export function endpointServesModel(
  endpoint: ProtocolProxyEndpoint,
  model: { provider: string; api?: string | null },
): boolean {
  return (
    endpoint.apis.includes(model.api ?? "") ||
    endpoint.extraProviders.includes(model.provider)
  );
}

export function protocolProxyEndpointById(
  id: ProtocolProxyId,
): ProtocolProxyEndpoint {
  const found = PROTOCOL_PROXY_ENDPOINTS.find((endpoint) => endpoint.id === id);
  if (!found) {
    throw new Error(`unknown protocol proxy endpoint: ${id}`);
  }
  return found;
}
