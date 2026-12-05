import type { AuthProfileStore } from "../agents/auth-profiles.js";
import { getKnownProvider } from "../agents/providers/known-providers.js";
import { describeConnectionUnavailable } from "../agents/providers/provider-access-message.js";
import {
  productionProviderAccessDeps,
  providerAccessDepsForStore,
  resolveProviderAccess,
} from "../agents/providers/provider-access.js";
import { getProvider } from "../agents/providers/store.js";
import { getVirtualAccountAdapter } from "../agents/providers/virtual-account-adapter.js";
import { curatedRowsForProvider } from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { GeneratedImageAsset, ImageGenerationProvider, ImageGenerationResult } from "./types.js";

// A GENERIC OpenAI-Images-compatible image provider, synthesised on demand for a
// CUSTOM connection -- a provider id we have no built-in adapter for, connected
// via the `providers` tool with a baseUrl. It POSTs the standard
// `{baseUrl}/images/generations` shape (b64_json), so it covers ANY service that
// speaks the OpenAI Images API -- the image equivalent of the chat custom-connect.
// Services with bespoke shapes (google `:generateContent`, fal's model-path API,
// openrouter's chat-modality images) keep their own dedicated adapters.
//
// Its key and endpoint are the custom connection's, through the provider access
// seam (plan one-provider-connection, phase 5): no key named after the
// connection is read from the environment, and the retired
// `models.providers.<id>.imageBaseUrl` is gone, so a connection generates
// images at its own endpoint.

type OpenAIImageApiResponse = {
  data?: Array<{
    b64_json?: string;
    revised_prompt?: string;
  }>;
};

/** apiTypes whose custom connections speak the OpenAI Images API
 *  (POST {baseUrl}/images/generations). "openai-responses" also covers Azure
 *  OpenAI custom connections, which onboard with that api and host gpt-image /
 *  DALL-E. ollama-native / anthropic / google / etc. are NOT included -- they
 *  use bespoke shapes (or expose no image API at all). */
const IMAGE_OK_APIS = new Set(["openai-completions", "openai-responses"]);

/**
 * A built-in provider whose catalogue file holds no chat or image rows (Voyage's
 * embeddings, Deepgram's transcription, the search providers): its store row
 * carries OpenAI-compatible tags only as connection tags, so it is never a
 * custom image connection, and its key is never sent to `{baseUrl}/models`.
 */
export function isKnownNonImageProvider(providerId: string): boolean {
  return getKnownProvider(providerId)?.curated === true && curatedRowsForProvider(providerId).length === 0;
}

const ROUTER_PARENT_TYPES = new Set(["cliproxy"]);

/**
 * A router-parent connection (e.g. `cliproxy`, or a custom-named router row
 * backed by a virtual-account adapter, router type, or `routerPanel` metadata)
 * whose upstream accounts are exposed as virtual accounts under their real
 * service providers. Never synthesize a standalone generic OpenAI-Images
 * adapter or list the router parent itself in `image_generate(action="list")`.
 */
export function isRouterParentImageProvider(providerId: string): boolean {
  const normalized = providerId.trim().toLowerCase();
  if (!normalized) {
    return false;
  }
  if (ROUTER_PARENT_TYPES.has(normalized) || getVirtualAccountAdapter(normalized)) {
    return true;
  }
  const record = getProvider(normalized);
  if (!record) {
    return false;
  }
  const recordType = record.type.trim().toLowerCase();
  return Boolean(
    ROUTER_PARENT_TYPES.has(recordType) || getVirtualAccountAdapter(record.type) || record.meta?.routerPanel,
  );
}

/** Is a custom connection eligible for the generic OpenAI-Images adapter? True
 *  when it has a baseUrl and an OpenAI-compatible api. Single source of truth
 *  for the registry fallback AND the action="list" discovery filter, so the two
 *  cannot drift. */
export function isOpenAiCompatibleImageConnection(entry: { baseUrl?: string; api?: string } | undefined): boolean {
  if (!entry) {
    return false;
  }
  return Boolean(entry.baseUrl?.trim()) && IMAGE_OK_APIS.has(entry.api ?? "");
}

const IMAGE_MODEL_HINT =
  /flux|dall-?e|gpt-image|sdxl|stable[-_ ]?diffusion|imagen|gemini-.*image|sd3|sana|kandinsky|ideogram|recraft|image-/iu;

/** Fetch the OpenAI-compatible model list (GET {baseUrl}/models) and split it into
 *  image-capable models (a `type: "image"` tag when present, else a name
 *  heuristic) and the rest. Best-effort -- returns an `error` string on failure. */
async function fetchOpenAICompatibleModels(
  baseUrl: string,
  apiKey: string | undefined,
  timeoutMs = 15_000,
): Promise<{ imageModels: string[]; otherModels: string[]; error?: string }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${baseUrl.replace(/\/+$/u, "")}/models`, {
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      signal: controller.signal,
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      return {
        imageModels: [],
        otherModels: [],
        error: `${response.status} ${text || response.statusText}`.slice(0, 200),
      };
    }
    const body = (await response.json()) as unknown;
    const obj = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
    const rows: unknown[] = Array.isArray(body)
      ? body
      : Array.isArray(obj.data)
        ? (obj.data as unknown[])
        : Array.isArray(obj.models)
          ? (obj.models as unknown[])
          : [];
    const imageModels: string[] = [];
    const otherModels: string[] = [];
    for (const row of rows) {
      if (!row || typeof row !== "object") {
        continue;
      }
      const r = row as Record<string, unknown>;
      const id = typeof r.id === "string" ? r.id : typeof r.name === "string" ? r.name : undefined;
      if (!id) {
        continue;
      }
      const type = typeof r.type === "string" ? r.type.toLowerCase() : undefined;
      if (type === "image" || (type === undefined && IMAGE_MODEL_HINT.test(id))) {
        imageModels.push(id);
      } else {
        otherModels.push(id);
      }
    }
    return { imageModels, otherModels };
  } catch (err) {
    return {
      imageModels: [],
      otherModels: [],
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timeout);
  }
}

const MODEL_DISCOVERY_TTL_MS = 15_000;
const modelDiscoveryCache = new Map<
  string,
  { value: { imageModels: string[]; otherModels: string[]; error?: string }; expires: number }
>();

/** Clear the live model-discovery cache. Wired into flushModelProviderCaches so
 *  an operator flush after a key/connection change takes effect at once rather
 *  than lingering for the 15s TTL. */
export function clearImageModelDiscoveryCache(): void {
  modelDiscoveryCache.clear();
}

/** Discover the image models a CUSTOM connection exposes -- its key and endpoint
 *  from the provider access seam, then list /models (cached briefly so a
 *  repeated action="list" doesn't re-hammer the endpoint). A connection that
 *  cannot serve is reported with the seam's reason, and nothing is called. */
export async function discoverCustomImageModels(params: {
  providerId: string;
  cfg: PlayerOneConfig;
  agentDir?: string;
  authStore?: AuthProfileStore;
}): Promise<{
  baseUrl?: string;
  imageModels: string[];
  otherModels: string[];
  error?: string;
}> {
  // Listing the models is asked for on purpose, and bills nothing: any account of the connection may answer it.
  const access = await resolveProviderAccess(
    {
      provider: params.providerId,
      cfg: params.cfg,
      agentDir: params.agentDir,
      kind: "image-generation",
      onPurpose: true,
    },
    params.authStore ? providerAccessDepsForStore(params.authStore) : productionProviderAccessDeps,
  );
  if (!access.ok) {
    return { imageModels: [], otherModels: [], error: describeConnectionUnavailable(access.provider, access.reason) };
  }
  const baseUrl = access.baseUrl?.trim();
  if (!baseUrl) {
    return { imageModels: [], otherModels: [], error: `The ${params.providerId} connection has no endpoint.` };
  }
  const now = Date.now();
  // Key on provider-id + baseUrl, NOT baseUrl alone: two distinct connections can
  // share an endpoint (e.g. api.x.ai/v1) yet hold DIFFERENT keys, so a
  // baseUrl-only key would let one ride the other's model list + auth context.
  const cacheKey = `${params.providerId}\u0000${baseUrl}`;
  const cached = modelDiscoveryCache.get(cacheKey);
  if (cached && cached.expires > now) {
    return { baseUrl, ...cached.value };
  }
  const result = await fetchOpenAICompatibleModels(baseUrl, access.apiKey);
  modelDiscoveryCache.set(cacheKey, { value: result, expires: now + MODEL_DISCOVERY_TTL_MS });
  return { baseUrl, ...result };
}

function sniffImageMime(buffer: Buffer): string {
  if (buffer.length >= 4 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return "image/png";
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }
  if (buffer.length >= 12 && buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP") {
    return "image/webp";
  }
  return "image/png";
}

function fileExtensionForMimeType(mimeType: string): string {
  const normalized = mimeType.toLowerCase().trim();
  if (normalized.includes("jpeg")) {
    return "jpg";
  }
  const slashIndex = normalized.indexOf("/");
  return slashIndex >= 0 ? normalized.slice(slashIndex + 1) || "png" : "png";
}

export function buildOpenAICompatibleImageGenerationProvider(providerId: string): ImageGenerationProvider {
  return {
    id: providerId,
    label: providerId,
    supportsVirtualTransport: true,
    capabilities: {
      // Conservative, OpenAI-standard params only (model/prompt/n/size); no
      // aspect_ratio/resolution, which some compatible hosts reject.
      generate: {
        maxCount: 4,
        supportsSize: true,
        supportsAspectRatio: false,
        supportsResolution: false,
      },
      edit: {
        enabled: false,
        maxCount: 0,
        maxInputImages: 0,
        supportsSize: false,
        supportsAspectRatio: false,
        supportsResolution: false,
      },
      // No geometry.sizes allowlist: supported sizes are HOST-dependent (an
      // Azure dall-e-3 takes 1792x1024, gpt-image hosts take 1536x1024) and
      // the adapter passes `size` through verbatim -- enumerating sizes here
      // would make capability validation reject requests the host accepts.
    },
    async generateImage(req): Promise<ImageGenerationResult> {
      // The runtime resolved the custom connection before this call (runtime.ts).
      const apiKey = req.connection?.apiKey; // secret-scan-ok: the connection's key passed on, no literal
      const baseUrl = req.connection?.baseUrl?.trim();
      if (!apiKey) {
        throw new Error(
          `The ${providerId} connection was not resolved for this call. Connect it on the Accounts page.`,
        );
      }
      if (!baseUrl) {
        throw new Error(`The ${providerId} connection has no endpoint. Connect it again with its base URL.`);
      }
      if ((req.inputImages?.length ?? 0) > 0) {
        throw new Error(`Image editing is not supported for the generic "${providerId}" provider.`);
      }

      const model = req.model?.trim();
      if (!model) {
        // No model pinned for a custom provider -- discover and surface the list
        // so the agent picks one rather than blind-guessing the first.
        const discovered = await fetchOpenAICompatibleModels(baseUrl, apiKey);
        const list =
          discovered.imageModels.length > 0
            ? discovered.imageModels.join(", ")
            : discovered.otherModels.slice(0, 15).join(", ");
        throw new Error(
          discovered.imageModels.length > 0
            ? `No model specified for "${providerId}". Image models available: ${list}. Re-run with model: "${providerId}/<one-of-these>".`
            : `No model specified for "${providerId}" and no image models detected${discovered.error ? ` (${discovered.error})` : ""}. Models found: ${list || "none"}. Pass model: "${providerId}/<model-id>" (or run action="list").`,
        );
      }

      const controller = new AbortController();
      const timeoutMs = req.timeoutMs;
      const timeout =
        typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
          ? setTimeout(() => controller.abort(), timeoutMs)
          : undefined;

      const wireModel = req.connection?.wireModelId ?? model;

      const body: Record<string, unknown> = {
        model: wireModel,
        prompt: req.prompt,
        n: Math.min(req.count ?? 1, 4),
        response_format: "b64_json",
      };
      if (req.size) {
        body.size = req.size;
      }

      const fetchFn = req.connection?.fetch ?? fetch;
      const response = await fetchFn(`${baseUrl.replace(/\/+$/u, "")}/images/generations`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      }).finally(() => {
        clearTimeout(timeout);
      });

      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw new Error(`${providerId} image generation failed (${response.status}): ${text || response.statusText}`);
      }

      const data = (await response.json()) as OpenAIImageApiResponse;
      const images: GeneratedImageAsset[] = (data.data ?? [])
        .map((entry, index) => {
          if (!entry.b64_json) {
            return null;
          }
          const buffer = Buffer.from(entry.b64_json, "base64");
          const mimeType = sniffImageMime(buffer);
          return {
            buffer,
            mimeType,
            fileName: `image-${index + 1}.${fileExtensionForMimeType(mimeType)}`,
            ...(entry.revised_prompt ? { revisedPrompt: entry.revised_prompt } : {}),
          };
        })
        .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

      if (images.length === 0) {
        throw new Error(`${providerId} image generation response missing image data`);
      }

      return { images, model };
    },
  };
}
