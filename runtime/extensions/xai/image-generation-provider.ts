import { curatedDispatchModelId, curatedImageModelIdsForProvider } from "player-one/plugin-sdk/curated-models";
import type {
  GeneratedImageAsset,
  ImageGenerationProvider,
  ImageGenerationResult,
} from "player-one/plugin-sdk/image-generation";
import { resolveApiKeyForProvider } from "player-one/plugin-sdk/provider-auth";

// xAI's image API is OpenAI-Images-compatible (POST /images/generations,
// b64_json output) at api.x.ai/v1, so this mirrors the openai adapter. xai is
// already a connectable provider (chat); registering this lets a connected xAI
// account generate images too.
const XAI_DEFAULT_IMAGE_BASE_URL = "https://api.x.ai/v1";
// The selectable models are the curated catalogue's xai rows tagged
// `image: "native"` (the catalogue owns the ids, their order and which one
// leads), read when asked so a refreshed catalogue reaches the next call; that
// keeps action="list" and the Images selector on one list.
function xaiImageModels(): string[] {
  return curatedImageModelIdsForProvider("xai");
}

/** The model a request goes to: the one it names (as the catalogue's current id), else the catalogue's first xAI image row. */
function xaiRequestImageModel(requested: string | undefined): string {
  if (requested) {
    return curatedDispatchModelId("xai", requested);
  }
  const first = xaiImageModels()[0];
  if (!first) {
    throw new Error("The model catalogue has no xAI image-generation model");
  }
  return first;
}
const XAI_SUPPORTED_ASPECT_RATIOS = ["1:1", "16:9", "9:16", "4:3", "3:4", "2:3", "3:2"] as const;

type XaiImageApiResponse = {
  data?: Array<{
    b64_json?: string;
    revised_prompt?: string;
  }>;
};

function resolveXaiBaseUrl(cfg: Parameters<typeof resolveApiKeyForProvider>[0]["cfg"]): string {
  const direct = cfg?.models?.providers?.xai?.baseUrl?.trim();
  return direct || XAI_DEFAULT_IMAGE_BASE_URL;
}

// xAI returns base64 image bytes with no content-type, so detect the format from
// the magic bytes (matching how fal/google derive the mime) rather than assuming.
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

export function buildXaiImageGenerationProvider(): ImageGenerationProvider {
  return {
    id: "xai",
    label: "xAI",
    get defaultModel() {
      return xaiImageModels()[0];
    },
    get models() {
      return xaiImageModels();
    },
    capabilities: {
      generate: {
        maxCount: 4,
        supportsSize: false,
        supportsAspectRatio: true,
        supportsResolution: true,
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
        aspectRatios: [...XAI_SUPPORTED_ASPECT_RATIOS],
        resolutions: ["1K", "2K"],
      },
    },
    async generateImage(req): Promise<ImageGenerationResult> {
      if ((req.inputImages?.length ?? 0) > 0) {
        throw new Error("xAI image generation provider does not support reference-image edits");
      }
      const auth = await resolveApiKeyForProvider({
        provider: "xai",
        cfg: req.cfg,
        agentDir: req.agentDir,
        store: req.authStore,
      });
      if (!auth.apiKey) {
        throw new Error("xAI API key missing");
      }

      const model = xaiRequestImageModel(req.model);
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
      if (req.aspectRatio && XAI_SUPPORTED_ASPECT_RATIOS.includes(req.aspectRatio as never)) {
        body.aspect_ratio = req.aspectRatio;
      }
      if (req.resolution) {
        body.resolution = req.resolution.toLowerCase();
      }

      const response = await fetch(`${resolveXaiBaseUrl(req.cfg)}/images/generations`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${auth.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      }).finally(() => {
        clearTimeout(timeout);
      });

      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw new Error(`xAI image generation failed (${response.status}): ${text || response.statusText}`);
      }

      const data = (await response.json()) as XaiImageApiResponse;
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

      return {
        images,
        model,
      };
    },
  };
}
