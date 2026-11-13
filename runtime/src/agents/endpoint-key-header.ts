/**
 * The header an endpoint takes its key in, when it names one besides the
 * wire's own (plan one-provider-connection, header keys; 2026-11-13).
 *
 * Azure OpenAI and Azure AI Foundry take a resource key in `api-key`, the
 * header Microsoft documents for it; an `Authorization: Bearer` there is for a
 * Microsoft Entra token. The CLI's custom endpoint onboarding used to write
 * the key into the provider's config headers for that reason. A provider's key
 * is its connection's and never the config's, so a credential-named config
 * header is retired (config/retired-provider-keys.ts) and the call carries the
 * connection's key here instead, in the header the endpoint names, whichever
 * way the endpoint was set up (the CLI or the Providers page). The wire still
 * sends the key in its own header as well, as it did beside the config header.
 *
 * Applied where every provider stream passes (pi-api-registry.ts), so no
 * caller has to remember it.
 */

/** Azure's own header for a resource key. */
export const AZURE_KEY_HEADER = "api-key";

/** The hosts of Azure OpenAI and Azure AI Foundry resources, in the public, US Government and China clouds. */
const AZURE_HOST_SUFFIXES = [
  ".openai.azure.com",
  ".services.ai.azure.com",
  ".cognitiveservices.azure.com",
  ".openai.azure.us",
  ".cognitiveservices.azure.us",
  ".openai.azure.cn",
  ".cognitiveservices.azure.cn",
];

/** The header an endpoint takes its key in besides the wire's own, or undefined when it names none. */
export function endpointKeyHeader(baseUrl: string | undefined): string | undefined {
  if (!baseUrl) {
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return undefined;
  }
  const host = url.hostname.toLowerCase();
  return url.protocol === "https:" && AZURE_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))
    ? AZURE_KEY_HEADER
    : undefined;
}

/**
 * The call's options with its key also in the header its endpoint names. A
 * call with no key, or to an endpoint that names no header, is returned as it
 * is; a header the caller set already is kept.
 */
export function withEndpointKeyHeader<T extends { apiKey?: string; headers?: Record<string, string | null> }>(
  model: { baseUrl?: string },
  options: T | undefined,
): T | undefined {
  const header = endpointKeyHeader(model.baseUrl);
  const apiKey = options?.apiKey?.trim(); // secret-scan-ok: variable, not a literal
  if (!header || !options || !apiKey) {
    return options;
  }
  const present = Object.keys(options.headers ?? {}).some((name) => name.toLowerCase() === header);
  return present ? options : { ...options, headers: { ...options.headers, [header]: apiKey } };
}
