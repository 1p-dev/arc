import { resolveApiKeyForProvider } from "../agents/model-auth.js";
import type {
  GeneratedImageAsset,
  ImageGenerationProvider,
  ImageGenerationResult,
} from "./types.js";

// A GENERIC OpenAI-Images-compatible image provider, synthesised on demand for a
// CUSTOM connection -- a provider id we have no built-in adapter for, connected
// via the `providers` tool with a baseUrl. It POSTs the standard
// `{baseUrl}/images/generations` shape (b64_json), so it covers ANY service that
// speaks the OpenAI Images API -- the image equivalent of the chat custom-connect.
// Services with bespoke shapes (google `:generateContent`, fal's model-path API,
// openrouter's chat-modality images) keep their own dedicated adapters.

const DEFAULT_SIZES = ["1024x1024", "1024x1536", "1536x1024"] as const;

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
    | Record<string, { baseUrl?: string } | undefined>
    | undefined;
  const direct = providers?.[providerId]?.baseUrl?.trim();
  return direct || undefined;
}

async function resolveCustomApiKey(
  providerId: string,
  req: {
    cfg: Parameters<typeof resolveApiKeyForProvider>[0]["cfg"];
    agentDir?: string;
    authStore?: unknown;
  },
): Promise<string | undefined> {
  // Vault (providers-tool connect, keyed by the connection name) + named env vars.
  try {
    const auth = await resolveApiKeyForProvider({
      provider: providerId,
      cfg: req.cfg,
      agentDir: req.agentDir,
      store: req.authStore as never,
    });
    if (auth?.apiKey) {
      return auth.apiKey;
    }
  } catch {
    // fall through to the derived env var
  }
  // "make its own name": a derived <ID>_API_KEY for an unnamed provider.
  const fromEnv = (process.env[deriveEnvVarName(providerId)] ?? "").trim();
  return fromEnv || undefined;
}

function sniffImageMime(buffer: Buffer): string {
  if (
    buffer.length >= 4 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  ) {
    return "image/png";
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    buffer.length >= 12 &&
    buffer.toString("ascii", 0, 4) === "RIFF" &&
    buffer.toString("ascii", 8, 12) === "WEBP"
  ) {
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

export function buildOpenAICompatibleImageGenerationProvider(
  providerId: string,
): ImageGenerationProvider {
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
      geometry: {
        sizes: [...DEFAULT_SIZES],
      },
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
        throw new Error(
          `Pass a model as "${providerId}/<model-id>" to generate with the custom provider.`,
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
        throw new Error(
          `${providerId} image generation failed (${response.status}): ${text || response.statusText}`,
        );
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
