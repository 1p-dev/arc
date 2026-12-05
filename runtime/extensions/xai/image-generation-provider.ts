import { curatedDispatchModelId, curatedImageModelIdsForProvider } from "player-one/plugin-sdk/curated-models";
import type {
  GeneratedImageAsset,
  ImageGenerationProvider,
  ImageGenerationResult,
  ImageGenerationSourceImage,
} from "player-one/plugin-sdk/image-generation";
import { imageConnection } from "player-one/plugin-sdk/image-generation-core";

// xAI's image API serves JSON at api.x.ai/v1: POST /images/generations for
// text-to-image and POST /images/edits for reference-image editing (1-5 photos
// via `image` for a single photo or `images` for 2-5 photos, never multipart).
// xai is already a connectable provider (chat); registering this lets a
// connected xAI account generate and edit images too.
const XAI_DEFAULT_IMAGE_BASE_URL = "https://api.x.ai/v1";
const XAI_MAX_COUNT = 4;
const XAI_MAX_INPUT_IMAGES = 5;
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

type XaiImageInput = {
  url: string;
  type: "image_url";
};

type XaiImageApiResponse = {
  data?: Array<{
    b64_json?: string;
    mime_type?: string | null;
    revised_prompt?: string;
  }>;
};

function toXaiInputImage(image: ImageGenerationSourceImage): XaiImageInput {
  const mimeType = image.mimeType?.trim() || "image/png";
  return {
    url: `data:${mimeType};base64,${image.buffer.toString("base64")}`,
    type: "image_url",
  };
}

function normalizeCount(count: number | undefined): number {
  const requested = typeof count === "number" && Number.isFinite(count) ? Math.trunc(count) : 1;
  return Math.max(1, Math.min(requested, XAI_MAX_COUNT));
}

// Detect the format from the actual magic bytes first (matching how fal/google
// derive the mime), falling back to any declared image/* mime_type from xAI.
function sniffImageMime(buffer: Buffer, declaredMimeType?: string | null): string {
  if (buffer.length >= 4 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return "image/png";
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }
  if (buffer.length >= 12 && buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP") {
    return "image/webp";
  }
  const declared = declaredMimeType?.split(";")[0]?.trim().toLowerCase();
  if (declared?.startsWith("image/")) {
    return declared;
  }
  return "image/png";
}

function fileExtensionForMimeType(mimeType: string): string {
  const normalized = mimeType.split(";")[0]?.toLowerCase().trim() ?? "image/png";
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
    supportsVirtualTransport: true,
    get defaultModel() {
      return xaiImageModels()[0];
    },
    get models() {
      return xaiImageModels();
    },
    capabilities: {
      generate: {
        maxCount: XAI_MAX_COUNT,
        supportsSize: false,
        supportsAspectRatio: true,
        supportsResolution: true,
      },
      edit: {
        enabled: true,
        maxCount: XAI_MAX_COUNT,
        maxInputImages: XAI_MAX_INPUT_IMAGES,
        supportsSize: false,
        supportsAspectRatio: true,
        supportsResolution: true,
      },
      geometry: {
        aspectRatios: [...XAI_SUPPORTED_ASPECT_RATIOS],
        resolutions: ["1K", "2K"],
      },
    },
    async generateImage(req): Promise<ImageGenerationResult> {
      const inputImages = req.inputImages ?? [];
      if (inputImages.length > XAI_MAX_INPUT_IMAGES) {
        throw new Error(
          `xAI image editing supports at most ${XAI_MAX_INPUT_IMAGES} reference images (got ${inputImages.length})`,
        );
      }
      const isEdit = inputImages.length > 0;
      // The xAI connection's key and endpoint, resolved by the runtime (plan one-provider-connection, phase 5).
      const { apiKey, baseUrl, wireModelId, fetch: fetchFn } = imageConnection(req, XAI_DEFAULT_IMAGE_BASE_URL);

      const model = xaiRequestImageModel(req.model);
      const controller = new AbortController();
      const timeoutMs = req.timeoutMs;
      const timeout =
        typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
          ? setTimeout(() => controller.abort(), timeoutMs)
          : undefined;

      const body: Record<string, unknown> = {
        model: wireModelId ?? model,
        prompt: req.prompt,
        n: normalizeCount(req.count),
        response_format: "b64_json",
      };
      if (inputImages.length === 1) {
        body.image = toXaiInputImage(inputImages[0]);
      } else if (inputImages.length > 1) {
        body.images = inputImages.map(toXaiInputImage);
      }
      if (req.aspectRatio && XAI_SUPPORTED_ASPECT_RATIOS.includes(req.aspectRatio as never)) {
        body.aspect_ratio = req.aspectRatio;
      }
      if (req.resolution) {
        body.resolution = req.resolution.toLowerCase();
      }

      const endpoint = isEdit ? `${baseUrl}/images/edits` : `${baseUrl}/images/generations`;
      const response = await (fetchFn ?? fetch)(endpoint, {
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
          `xAI image ${isEdit ? "edit" : "generation"} failed (${response.status}): ${text || response.statusText}`,
        );
      }

      const data = (await response.json()) as XaiImageApiResponse;
      const images: GeneratedImageAsset[] = [];
      for (const entry of data.data ?? []) {
        const b64 = entry.b64_json?.trim();
        if (!b64) {
          continue;
        }
        const buffer = Buffer.from(b64, "base64");
        const mimeType = sniffImageMime(buffer, entry.mime_type);
        images.push({
          buffer,
          mimeType,
          fileName: `image-${images.length + 1}.${fileExtensionForMimeType(mimeType)}`,
          ...(entry.revised_prompt ? { revisedPrompt: entry.revised_prompt } : {}),
        });
      }

      return {
        images,
        model,
      };
    },
  };
}
