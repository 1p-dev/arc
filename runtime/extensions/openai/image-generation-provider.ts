import { curatedDispatchModelId } from "player-one/plugin-sdk/curated-models";
import type { ImageGenerationProvider } from "player-one/plugin-sdk/image-generation";
import { imageConnection } from "player-one/plugin-sdk/image-generation-core";
import { openaiDefaultImageModel } from "player-one/plugin-sdk/provider-models";

const DEFAULT_OPENAI_IMAGE_BASE_URL = "https://api.openai.com/v1";
const DEFAULT_OUTPUT_MIME = "image/png";
const DEFAULT_SIZE = "1024x1024";
const OPENAI_SUPPORTED_SIZES = ["1024x1024", "1024x1536", "1536x1024"] as const;

type OpenAIImageApiResponse = {
  data?: Array<{
    b64_json?: string;
    revised_prompt?: string;
  }>;
};

export function buildOpenAIImageGenerationProvider(): ImageGenerationProvider {
  return {
    id: "openai",
    label: "OpenAI",
    supportsVirtualTransport: true,
    get defaultModel() {
      return openaiDefaultImageModel();
    },
    get models() {
      const model = openaiDefaultImageModel();
      return model ? [model] : [];
    },
    capabilities: {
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
        sizes: [...OPENAI_SUPPORTED_SIZES],
      },
    },
    async generateImage(req) {
      if ((req.inputImages?.length ?? 0) > 0) {
        throw new Error("OpenAI image generation provider does not support reference-image edits");
      }
      // The OpenAI connection's key and endpoint, resolved by the runtime (plan one-provider-connection, phase 5).
      const { apiKey, baseUrl, wireModelId, fetch: fetchFn } = imageConnection(req, DEFAULT_OPENAI_IMAGE_BASE_URL);
      // A requested image model has had no pin or config pass: a superseded id goes as its successor.
      const model = req.model ? curatedDispatchModelId("openai", req.model) : openaiDefaultImageModel();
      if (!model) {
        throw new Error("The model catalogue has no OpenAI image-generation model");
      }

      const controller = new AbortController();
      const timeoutMs = req.timeoutMs;
      const timeout =
        typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
          ? setTimeout(() => controller.abort(), timeoutMs)
          : undefined;

      const response = await (fetchFn ?? fetch)(`${baseUrl}/images/generations`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: wireModelId ?? model,
          prompt: req.prompt,
          n: req.count ?? 1,
          size: req.size ?? DEFAULT_SIZE,
        }),
        signal: controller.signal,
      }).finally(() => {
        clearTimeout(timeout);
      });

      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw new Error(`OpenAI image generation failed (${response.status}): ${text || response.statusText}`);
      }

      const data = (await response.json()) as OpenAIImageApiResponse;
      const images = (data.data ?? [])
        .map((entry, index) => {
          if (!entry.b64_json) {
            return null;
          }
          return {
            buffer: Buffer.from(entry.b64_json, "base64"),
            mimeType: DEFAULT_OUTPUT_MIME,
            fileName: `image-${index + 1}.png`,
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
