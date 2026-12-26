import { resolveOllamaApiBase } from "../agents/ollama-models.js";
import { describeConnectionUnavailable } from "../agents/providers/provider-access-message.js";
import {
  isProviderSwitchedOff,
  type ProviderAccessReason,
  resolveProviderAccess,
} from "../agents/providers/provider-access.js";
import { formatErrorMessage } from "../infra/errors.js";
import type { SsrFPolicy } from "../infra/net/ssrf.js";
import { resolveEmbeddingModel } from "./catalogue.js";
import type { EmbeddingProvider, EmbeddingProviderOptions } from "./provider.js";
import { buildRemoteBaseUrlPolicy, withRemoteHttpResponse } from "./remote-http.js";
import type { EmbeddingUnavailable } from "./unavailable.js";
import { sanitizeAndNormalizeEmbedding } from "./vectors.js";

export type OllamaEmbeddingClient = {
  baseUrl: string;
  headers: Record<string, string>;
  ssrfPolicy?: SsrFPolicy;
  model: string;
  embedBatch: (texts: string[]) => Promise<number[][]>;
};
type OllamaEmbeddingClientConfig = Omit<OllamaEmbeddingClient, "embedBatch">;

/**
 * The configured model. Ollama is self-hosted, so the catalogue names no
 * default for it and an unset model is refused, naming the setting.
 */
function normalizeOllamaModel(model: string): string {
  return resolveEmbeddingModel({ provider: "ollama", model, prefixes: ["ollama/"] });
}

/** Ollama's switches or its account keep it from this call: nothing is sent, and `unavailable` says why as a value. */
export class OllamaAccessRefusedError extends Error {
  readonly unavailable: EmbeddingUnavailable;
  constructor(reason: ProviderAccessReason, message?: string) {
    super(message ?? describeConnectionUnavailable("ollama", reason));
    this.name = "OllamaAccessRefusedError";
    this.unavailable = { reason, provider: "ollama", ...(message ? { message } : {}) };
  }
}

/**
 * A local Ollama usually takes no key. One behind a key (Ollama connected on
 * the Accounts page with one) is called with its connection's key, through
 * the provider access seam, as chat calls it; an environment key or the
 * config's inline key is never read (plan one-provider-connection, phase 7).
 * Only an Ollama with no stored account goes without one. With an account, whatever keeps it from the call (its
 * switches, the chat's account pool, a cooldown) refuses the embedding: needing no key is no way past them.
 */
async function resolveOllamaApiKey(options: EmbeddingProviderOptions): Promise<string | undefined> {
  // Asked first: with no stored account the seam answers `not-connected`, whatever the provider's switch says.
  if (isProviderSwitchedOff("ollama")) {
    throw new OllamaAccessRefusedError("switched-off");
  }
  const access = await resolveProviderAccess({ provider: "ollama", cfg: options.config, agentDir: options.agentDir });
  if (access.ok) {
    return access.apiKey;
  }
  if (access.reason === "not-connected") {
    return undefined;
  }
  throw new OllamaAccessRefusedError(access.reason, access.message);
}

async function resolveOllamaEmbeddingClient(options: EmbeddingProviderOptions): Promise<OllamaEmbeddingClientConfig> {
  const providerConfig = options.config.models?.providers?.ollama;
  const rawBaseUrl = providerConfig?.baseUrl?.trim();
  const baseUrl = resolveOllamaApiBase(rawBaseUrl);
  const model = normalizeOllamaModel(options.model);
  const headerOverrides = Object.assign({}, providerConfig?.headers);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...headerOverrides,
  };
  const apiKey = await resolveOllamaApiKey(options);
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  return {
    baseUrl,
    headers,
    ssrfPolicy: buildRemoteBaseUrlPolicy(baseUrl),
    model,
  };
}

export async function createOllamaEmbeddingProvider(
  options: EmbeddingProviderOptions,
): Promise<{ provider: EmbeddingProvider; client: OllamaEmbeddingClient }> {
  const client = await resolveOllamaEmbeddingClient(options);
  const embedUrl = `${client.baseUrl.replace(/\/$/, "")}/api/embeddings`;

  const embedOne = async (text: string): Promise<number[]> => {
    const json = await withRemoteHttpResponse({
      url: embedUrl,
      ssrfPolicy: client.ssrfPolicy,
      init: {
        method: "POST",
        headers: client.headers,
        body: JSON.stringify({ model: client.model, prompt: text }),
      },
      onResponse: async (res) => {
        if (!res.ok) {
          throw new Error(`Ollama embeddings HTTP ${res.status}: ${await res.text()}`);
        }
        return (await res.json()) as { embedding?: number[] };
      },
    });
    if (!Array.isArray(json.embedding)) {
      throw new Error(`Ollama embeddings response missing embedding[]`);
    }
    return sanitizeAndNormalizeEmbedding(json.embedding);
  };

  const provider: EmbeddingProvider = {
    id: "ollama",
    model: client.model,
    embedQuery: embedOne,
    embedBatch: async (texts: string[]) => {
      // Ollama /api/embeddings accepts one prompt per request.
      return await Promise.all(texts.map(embedOne));
    },
  };

  return {
    provider,
    client: {
      ...client,
      embedBatch: async (texts) => {
        try {
          return await provider.embedBatch(texts);
        } catch (err) {
          throw new Error(formatErrorMessage(err), { cause: err });
        }
      },
    },
  };
}
