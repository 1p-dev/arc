/**
 * What an Amazon Bedrock connection may say. Its credential is a Bedrock API
 * key that pi-ai sends as a bearer token to the connection's endpoint, and an
 * endpoint that is not a standard Bedrock runtime host is used as given
 * (pi-ai `bedrock-converse-stream.js`, shouldUseExplicitBedrockEndpoint). So a
 * stored endpoint is held to the regions the connect card offers, and the wire
 * API to Converse, wherever a connection is written (`providers.connect`,
 * `providers.set` and the agent's `providers` tool).
 */
import { bedrockRuntimeBaseUrl, normalizeProviderId } from "player-one/plugin-sdk/provider-models";

const PROVIDER_ID = "amazon-bedrock";
const CONVERSE_API = "bedrock-converse-stream";
const ALLOWED_CONNECT_REGIONS = ["us-east-1", "us-east-2", "us-west-2"] as const;

/** Meta keys that would otherwise name an endpoint or wire API. */
const META_ENDPOINT_KEYS = ["baseUrl", "api", "endpoint"] as const;

const trimSlash = (url: string): string => url.trim().replace(/\/+$/, "");

/** The endpoints a Bedrock connection may name: the connect card's regions. */
export function amazonBedrockConnectEndpoints(): string[] {
  return ALLOWED_CONNECT_REGIONS.map((region) => trimSlash(bedrockRuntimeBaseUrl(region)));
}

export type AmazonBedrockConnectionWrite = {
  id: string;
  type?: string;
  baseUrl?: string;
  api?: string;
  meta?: Record<string, unknown>;
};

/**
 * Why a provider write cannot be saved as an Amazon Bedrock connection, or
 * undefined when it can (or names another provider). Only the id's
 * normalised form counts, so an alias (`bedrock`, `aws-bedrock`) is held to
 * the same rule.
 */
export function amazonBedrockConnectionProblem(write: AmazonBedrockConnectionWrite): string | undefined {
  if (normalizeProviderId(write.id) !== PROVIDER_ID) {
    return undefined;
  }
  // The type picks the probe's default endpoint and wire shape (`ollama` probes
  // 127.0.0.1:11434), so a Bedrock connection is of Bedrock's type or none.
  if (write.type !== undefined && write.type !== PROVIDER_ID) {
    return `Amazon Bedrock connects as type ${JSON.stringify(PROVIDER_ID)}, not ${JSON.stringify(write.type)}`;
  }
  // The overlay spreads meta under the connection, so an endpoint in meta would
  // name where the key goes without passing the check below.
  const metaEndpointKey = META_ENDPOINT_KEYS.find((key) => write.meta && key in write.meta);
  if (metaEndpointKey) {
    return `Amazon Bedrock takes its endpoint from the region it connects to, not from meta.${metaEndpointKey}`;
  }
  if (write.api !== undefined && write.api !== CONVERSE_API) {
    return `Amazon Bedrock connects over ${CONVERSE_API} only, not ${JSON.stringify(write.api)}`;
  }
  if (write.baseUrl !== undefined) {
    const allowed = amazonBedrockConnectEndpoints();
    if (!allowed.includes(trimSlash(write.baseUrl))) {
      return `Amazon Bedrock connects to one of its regional endpoints (${allowed.join(", ")}), not ${JSON.stringify(write.baseUrl)}`;
    }
  }
  return undefined;
}
