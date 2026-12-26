import type { ImageGenerationRequest } from "./types.js";

/**
 * The key and endpoint an image adapter on a connection calls with: the
 * provider's connection the runtime handed over (`request.connection`, from the
 * provider access seam), and its endpoint, else the adapter's own default for
 * the provider. Never a configured URL, an environment key or an inline config
 * key (plan one-provider-connection, phase 5). The runtime refuses a candidate
 * whose connection cannot serve before it calls the adapter, so a missing
 * connection here is a caller that bypassed the runtime.
 */
export function imageConnection(
  request: Pick<ImageGenerationRequest, "provider" | "connection">,
  defaultBaseUrl: string,
): { apiKey: string; baseUrl: string; wireModelId?: string; fetch?: typeof fetch } {
  const apiKey = request.connection?.apiKey?.trim(); // secret-scan-ok: the connection's key passed on, no literal
  if (!apiKey) {
    throw new Error(
      `${request.provider} image generation has no connection. Connect ${request.provider} on the Accounts page (Admin → Accounts & Pools).`,
    );
  }
  return {
    apiKey,
    baseUrl: (request.connection?.baseUrl?.trim() || defaultBaseUrl).replace(/\/+$/u, ""),
    ...(request.connection?.wireModelId ? { wireModelId: request.connection.wireModelId } : {}),
    ...(request.connection?.fetch ? { fetch: request.connection.fetch } : {}),
  };
}
