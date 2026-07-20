/**
 * Descriptor for the scoped OpenAI-compatible endpoint.
 *
 * Both the HTTP auth wrapper and gateway RPC layer read this so its paths and
 * labels have one source of truth.
 */

export type ProtocolProxyId = "openai";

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
    scope: "completions",
  },
] as const;

export function protocolProxyEndpointById(id: ProtocolProxyId): ProtocolProxyEndpoint {
  const found = PROTOCOL_PROXY_ENDPOINTS.find((endpoint) => endpoint.id === id);
  if (!found) {
    throw new Error(`unknown protocol proxy endpoint: ${id}`);
  }
  return found;
}
