import { curatedImageModelIdsForProvider } from "player-one/plugin-sdk/curated-models";
import type {
  GeneratedImageAsset,
  ImageGenerationProvider,
  ImageGenerationRequest,
  ImageGenerationResult,
  ImageGenerationSourceImage,
} from "player-one/plugin-sdk/image-generation";
import { imageConnection } from "player-one/plugin-sdk/image-generation-core";

// OpenRouter generates images via the chat-completions endpoint with
// `modalities: ["image", "text"]` (NOT an /images/generations endpoint), so the
// image bytes come back inside the assistant message. openrouter is already a
// connectable provider (chat) and is an aggregator that fronts many image
// backends (Gemini image, GPT image, ...), which is the closest thing to
// "coverage for providers we haven't explicitly added".
const OPENROUTER_DEFAULT_BASE_URL = "https://openrouter.ai/api/v1";
// The image models are the catalogue's openrouter rows graded `image: native`,
// read on every call; the first is the default.
function openRouterImageModels(): string[] {
  return curatedImageModelIdsForProvider("openrouter");
}
const DEFAULT_TIMEOUT_MS = 180_000;
const MAX_IMAGE_RESULTS = 4;
const SUPPORTED_ASPECT_RATIOS = ["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function extFromMime(mimeType: string): string {
  if (mimeType.includes("png")) return "png";
  if (mimeType.includes("webp")) return "webp";
  return "jpg";
}

function toImageDataUrl(img: ImageGenerationSourceImage): string {
  return `data:${img.mimeType};base64,${img.buffer.toString("base64")}`;
}

// Where base64 ends: one character outside it is looked for, as a pattern with a minimum of one can overflow the stack.
const NOT_BASE64 = /[^A-Za-z0-9+/=]/g;
function endOfBase64(text: string, start: number): number {
  NOT_BASE64.lastIndex = start;
  return NOT_BASE64.exec(text)?.index ?? text.length;
}

function dataUrlToAsset(dataUrl: string, index: number): GeneratedImageAsset | null {
  const text = dataUrl.trim();
  const semicolon = text.indexOf(";");
  if (!text.startsWith("data:") || semicolon <= "data:".length) return null;
  if (!text.startsWith(";base64,", semicolon)) return null;
  const body = text.slice(semicolon + ";base64,".length);
  if (!body || endOfBase64(body, 0) < body.length) return null;
  const mimeType = text.slice("data:".length, semicolon);
  return {
    buffer: Buffer.from(body, "base64"),
    mimeType,
    fileName: `image-${index + 1}.${extFromMime(mimeType)}`,
  };
}

/** Pull generated images out of an OpenRouter chat-completions response. They
 *  arrive as data URLs under `message.images[].image_url.url`, as `data:` URLs
 *  embedded in string content, or as image/inline-data parts in array content. */
function extractOpenRouterImages(body: unknown): GeneratedImageAsset[] {
  const images: GeneratedImageAsset[] = [];
  if (!isRecord(body) || !Array.isArray(body.choices)) return images;
  const pushDataUrl = (url: string | undefined) => {
    if (!url) return;
    const asset = dataUrlToAsset(url, images.length);
    if (asset) images.push(asset);
  };
  for (const choice of body.choices) {
    if (!isRecord(choice)) continue;
    const message = choice.message;
    if (!isRecord(message)) continue;

    if (Array.isArray(message.images)) {
      for (const entry of message.images) {
        if (!isRecord(entry)) continue;
        const imageUrl = entry.image_url ?? entry.imageUrl;
        if (isRecord(imageUrl) && typeof imageUrl.url === "string") pushDataUrl(imageUrl.url);
      }
    }

    const content = message.content;
    if (typeof content === "string") {
      const head = /data:image\/[^;]+;base64,/g;
      for (let found = head.exec(content); found; found = head.exec(content)) {
        head.lastIndex = endOfBase64(content, head.lastIndex);
        pushDataUrl(content.slice(found.index, head.lastIndex));
      }
    } else if (Array.isArray(content)) {
      for (const part of content) {
        if (!isRecord(part)) continue;
        if (part.type === "image_url") {
          const imageUrl = part.image_url ?? part.imageUrl;
          if (isRecord(imageUrl) && typeof imageUrl.url === "string") pushDataUrl(imageUrl.url);
        } else if (typeof part.b64_json === "string") {
          images.push({
            buffer: Buffer.from(part.b64_json, "base64"),
            mimeType: "image/png",
            fileName: `image-${images.length + 1}.png`,
          });
        } else {
          const inline = part.inlineData ?? part.inline_data;
          if (isRecord(inline) && typeof inline.data === "string") {
            const mimeType =
              (typeof inline.mimeType === "string" && inline.mimeType) ||
              (typeof inline.mime_type === "string" && inline.mime_type) ||
              "image/png";
            images.push({
              buffer: Buffer.from(inline.data, "base64"),
              mimeType,
              fileName: `image-${images.length + 1}.${extFromMime(mimeType)}`,
            });
          }
        }
      }
    }
  }
  return images;
}

// `google/gemini-` is OpenRouter's vendor namespace for Google's Gemini family, not a model id: it picks the
// Gemini image_config shape for every Gemini image model, current or future.
function isGeminiImageModel(model: string): boolean {
  return model.startsWith("google/gemini-");
}

function buildMessageContent(req: ImageGenerationRequest): unknown {
  const inputImages = req.inputImages ?? [];
  if (inputImages.length === 0) return req.prompt;
  return [
    { type: "text", text: req.prompt },
    ...inputImages.map((img) => ({ type: "image_url", image_url: { url: toImageDataUrl(img) } })),
  ];
}

function buildImageConfig(req: ImageGenerationRequest, model: string): Record<string, unknown> {
  if (!isGeminiImageModel(model)) return {};
  const config: Record<string, unknown> = {};
  if (req.aspectRatio) config.aspect_ratio = req.aspectRatio;
  if (req.resolution) config.image_size = req.resolution;
  return config;
}

export function buildOpenRouterImageGenerationProvider(): ImageGenerationProvider {
  return {
    id: "openrouter",
    label: "OpenRouter",
    supportsVirtualTransport: true,
    get defaultModel() {
      return openRouterImageModels()[0];
    },
    get models() {
      return openRouterImageModels();
    },
    capabilities: {
      generate: {
        maxCount: MAX_IMAGE_RESULTS,
        supportsSize: false,
        supportsAspectRatio: true,
        supportsResolution: true,
      },
      edit: {
        enabled: true,
        maxCount: MAX_IMAGE_RESULTS,
        maxInputImages: 5,
        supportsSize: false,
        supportsAspectRatio: true,
        supportsResolution: true,
      },
      geometry: {
        aspectRatios: [...SUPPORTED_ASPECT_RATIOS],
        resolutions: ["1K", "2K", "4K"],
      },
    },
    async generateImage(req): Promise<ImageGenerationResult> {
      // The OpenRouter connection's key and endpoint, resolved by the runtime (plan one-provider-connection, phase 5).
      const { apiKey, baseUrl, wireModelId, fetch: fetchFn } = imageConnection(req, OPENROUTER_DEFAULT_BASE_URL);
      const model = req.model || openRouterImageModels()[0];
      if (!model) {
        throw new Error("The model catalogue has no OpenRouter image model");
      }
      const imageConfig = buildImageConfig(req, model);
      const count = Math.max(1, Math.min(MAX_IMAGE_RESULTS, Math.trunc(req.count ?? 1)));

      const controller = new AbortController();
      const timeoutMs = req.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const timeout =
        Number.isFinite(timeoutMs) && timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : undefined;

      const response = await (fetchFn ?? fetch)(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          "HTTP-Referer": "https://1p.dev",
          "X-OpenRouter-Title": "Player One",
        },
        body: JSON.stringify({
          model: wireModelId ?? model,
          messages: [{ role: "user", content: buildMessageContent(req) }],
          modalities: ["image", "text"],
          n: count,
          ...(Object.keys(imageConfig).length > 0 ? { image_config: imageConfig } : {}),
        }),
        signal: controller.signal,
      }).finally(() => {
        clearTimeout(timeout);
      });

      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw new Error(`OpenRouter image generation failed (${response.status}): ${text || response.statusText}`);
      }

      const images = extractOpenRouterImages(await response.json());
      if (images.length === 0) {
        throw new Error("OpenRouter image generation response missing image data");
      }
      return { images, model };
    },
  };
}
