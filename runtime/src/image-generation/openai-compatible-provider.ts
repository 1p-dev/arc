import type { AuthProfileStore } from "../agents/auth-profiles.js";
import { ensureAuthProfileStore, hasVaultCutoverForProvider, resolveApiKeyForProvider } from "../agents/model-auth.js";
import { isPlatformCredentialEnvironmentKey } from "../vault/platform-credential-env.js";
import type { GeneratedImageAsset, ImageGenerationProvider, ImageGenerationResult } from "./types.js";

// A GENERIC OpenAI-Images-compatible image provider, synthesised on demand for a
// CUSTOM connection -- a provider id we have no built-in adapter for, connected
// via the `providers` tool with a baseUrl. It POSTs the standard
// `{baseUrl}/images/generations` shape (b64_json), so it covers ANY service that
// speaks the OpenAI Images API -- the image equivalent of the chat custom-connect.
// Services with bespoke shapes (google `:generateContent`, fal's model-path API,
// openrouter's chat-modality images) keep their own dedicated adapters.

type OpenAIImageApiResponse = {
  data?: Array<{
    b64_json?: string;
    revised_prompt?: string;
  }>;
};

/** A conventional env-var name for a provider we were never told the name of:
 *  "my-img-host" -> "MY_IMG_HOST_API_KEY". The "make its own name" fallback. */
function deriveEnvVarName(providerId: string): string {
  return `${providerId.toUpperCase().replace(/[^A-Z0-9]+/gu, "_")}_API_KEY`;
}

function resolveCustomBaseUrl(
  cfg: Parameters<typeof resolveApiKeyForProvider>[0]["cfg"],
  providerId: string,
): string | undefined {
  const providers = cfg?.models?.providers as
    | Record<string, { baseUrl?: string; imageBaseUrl?: string } | undefined>
    | undefined;
  const entry = providers?.[providerId];
  // A connection may set `imageBaseUrl` when its image endpoint differs from the
  // chat `baseUrl` (e.g. a host whose chat baseUrl is the site root, not the
  // OpenAI-compatible `/v1`). Fall back to `baseUrl`.
  const direct = entry?.imageBaseUrl?.trim() || entry?.baseUrl?.trim();
  return direct || undefined;
}

/** apiTypes whose custom connections speak the OpenAI Images API
 *  (POST {baseUrl}/images/generations). "openai-responses" also covers Azure
 *  OpenAI custom connections, which onboard with that api and host gpt-image /
 *  DALL-E. ollama-native / anthropic / google / etc. are NOT included -- they
 *  use bespoke shapes (or expose no image API at all). */
const IMAGE_OK_APIS = new Set(["openai-completions", "openai-responses"]);

/** Is a custom connection eligible for the generic OpenAI-Images adapter? True
 *  when it carries an explicit imageBaseUrl opt-in, OR a baseUrl plus an
 *  OpenAI-compatible api. Single source of truth for the registry fallback AND
 *  the action="list" discovery filter, so the two cannot drift. */
export function isOpenAiCompatibleImageConnection(
  entry: { baseUrl?: string; imageBaseUrl?: string; api?: string } | undefined,
): boolean {
  if (!entry) {
    return false;
  }
  if (entry.imageBaseUrl?.trim()) {
    return true;
  }
  return Boolean(entry.baseUrl?.trim()) && IMAGE_OK_APIS.has(entry.api ?? "");
}

async function resolveCustomApiKey(
  providerId: string,
  req: {
    cfg: Parameters<typeof resolveApiKeyForProvider>[0]["cfg"];
    agentDir?: string;
    authStore?: unknown;
  },
): Promise<string | undefined> {
  const authStore = (req.authStore as AuthProfileStore | undefined) ?? ensureAuthProfileStore(req.agentDir);
  const vaultCutover = hasVaultCutoverForProvider(authStore, providerId);
  // Vault (providers-tool connect, keyed by the connection name) + named env vars.
  try {
    const auth = await resolveApiKeyForProvider({
      provider: providerId,
      cfg: req.cfg,
      agentDir: req.agentDir,
      store: authStore,
    });
    if (auth?.apiKey) {
      return auth.apiKey;
    }
  } catch (error) {
    if (vaultCutover) {
      throw error;
    }
    // fall through to the derived env var
  }
  if (vaultCutover) {
    return undefined;
  }
  // "make its own name": a derived <ID>_API_KEY for an unnamed provider, never
  // a platform credential (a provider named `google` or `groq` derives one).
  const envVarName = deriveEnvVarName(providerId);
  if (isPlatformCredentialEnvironmentKey(envVarName)) {
    return undefined;
  }
  const fromEnv = (process.env[envVarName] ?? "").trim();
  return fromEnv || undefined;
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

/** Discover the image models a CUSTOM connection exposes -- resolve its baseUrl +
 *  key, then list /models (cached briefly so a repeated action="list" doesn't
 *  re-hammer the endpoint). Returns null when the id has no custom baseUrl. */
export async function discoverCustomImageModels(params: {
  providerId: string;
  cfg: Parameters<typeof resolveApiKeyForProvider>[0]["cfg"];
  agentDir?: string;
}): Promise<{
  baseUrl: string;
  imageModels: string[];
  otherModels: string[];
  error?: string;
} | null> {
  const baseUrl = resolveCustomBaseUrl(params.cfg, params.providerId);
  if (!baseUrl) {
    return null;
  }
  const now = Date.now();
  // Key on provider-id + baseUrl, NOT baseUrl alone: two distinct connections can
  // share an endpoint (e.g. api.x.ai/v1) yet resolve DIFFERENT keys, so a
  // baseUrl-only key would let one ride the other's model list + auth context.
  const cacheKey = `${params.providerId}\u0000${baseUrl}`;
  const cached = modelDiscoveryCache.get(cacheKey);
  if (cached && cached.expires > now) {
    return { baseUrl, ...cached.value };
  }
  const apiKey = await resolveCustomApiKey(params.providerId, {
    cfg: params.cfg,
    agentDir: params.agentDir,
  });
  const result = await fetchOpenAICompatibleModels(baseUrl, apiKey);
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
      const baseUrl = resolveCustomBaseUrl(req.cfg, providerId);
      if (!baseUrl) {
        throw new Error(
          `No baseUrl configured for image provider "${providerId}". Connect it with the providers tool (name + baseUrl + key).`,
        );
      }
      if ((req.inputImages?.length ?? 0) > 0) {
        throw new Error(`Image editing is not supported for the generic "${providerId}" provider.`);
      }

      const apiKey = await resolveCustomApiKey(providerId, req);
      if (!apiKey) {
        throw new Error(
          `API key missing for "${providerId}". Connect it with the providers tool, or set ${deriveEnvVarName(providerId)}.`,
        );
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

      const body: Record<string, unknown> = {
        model,
        prompt: req.prompt,
        n: Math.min(req.count ?? 1, 4),
        response_format: "b64_json",
      };
      if (req.size) {
        body.size = req.size;
      }

      const response = await fetch(`${baseUrl.replace(/\/+$/u, "")}/images/generations`, {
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
