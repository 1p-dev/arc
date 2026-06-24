import type {
  GeneratedImageAsset,
  ImageGenerationProvider,
  ImageGenerationResult,
} from "openclaw/plugin-sdk/image-generation";
import { resolveApiKeyForProvider } from "openclaw/plugin-sdk/provider-auth";

// xAI's image API is OpenAI-Images-compatible (POST /images/generations,
// b64_json output) at api.x.ai/v1, so this mirrors the openai adapter. xai is
// already a connectable provider (chat); registering this lets a connected xAI
// account generate images too.
const XAI_DEFAULT_IMAGE_BASE_URL = "https://api.x.ai/v1";
// The live xAI Imagine image model (verified against api.x.ai, 2026-06-24).
// grok-2-image-1212 is stale/legacy: it failed at call time, which is what caused
// the silent fall-through to the configured default (FLUX/Google) before the
// image_generate `allowFallback` change made pinned-model failures report.
const XAI_DEFAULT_IMAGE_MODEL = "grok-imagine-image-quality";
const XAI_IMAGE_MODELS = [XAI_DEFAULT_IMAGE_MODEL];
const DEFAULT_OUTPUT_MIME = "image/jpeg";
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

export function buildXaiImageGenerationProvider(): ImageGenerationProvider {
  return {
    id: "xai",
    label: "xAI",
    defaultModel: XAI_DEFAULT_IMAGE_MODEL,
    models: [...XAI_IMAGE_MODELS],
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

      const controller = new AbortController();
      const timeoutMs = req.timeoutMs;
      const timeout =
        typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
          ? setTimeout(() => controller.abort(), timeoutMs)
          : undefined;

      const body: Record<string, unknown> = {
        model: req.model || XAI_DEFAULT_IMAGE_MODEL,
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
        throw new Error(
          `xAI image generation failed (${response.status}): ${text || response.statusText}`,
        );
      }

      const data = (await response.json()) as XaiImageApiResponse;
      const images: GeneratedImageAsset[] = (data.data ?? [])
        .map((entry, index) => {
          if (!entry.b64_json) {
            return null;
          }
          return {
            buffer: Buffer.from(entry.b64_json, "base64"),
            mimeType: DEFAULT_OUTPUT_MIME,
            fileName: `image-${index + 1}.jpg`,
            ...(entry.revised_prompt ? { revisedPrompt: entry.revised_prompt } : {}),
          };
        })
        .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

      return {
        images,
        model: req.model || XAI_DEFAULT_IMAGE_MODEL,
      };
    },
  };
}
