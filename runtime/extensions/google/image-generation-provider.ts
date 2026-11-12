import {
  curatedDispatchModelId,
  curatedImageGeometry,
  curatedImageModelIdsForProvider,
} from "player-one/plugin-sdk/curated-models";
import type { ImageGenerationProvider, ImageGenerationResolution } from "player-one/plugin-sdk/image-generation";
import { imageGenerationRefusal } from "player-one/plugin-sdk/image-generation-core";
import { assertOkOrThrowHttpError, normalizeBaseUrl, postJsonRequest } from "player-one/plugin-sdk/media-understanding";
import { resolveApiKeyForProvider } from "player-one/plugin-sdk/provider-auth";
import { parseGeminiAuth } from "player-one/plugin-sdk/provider-google";

const IMAGE_GENERATION_RESOLUTIONS: ReadonlySet<string> = new Set<ImageGenerationResolution>(["1K", "2K", "4K"]);

/** A catalogue row's resolution, as the image-generation contract names it. */
function isImageGenerationResolution(value: string): value is ImageGenerationResolution {
  return IMAGE_GENERATION_RESOLUTIONS.has(value);
}

const DEFAULT_GOOGLE_IMAGE_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";

/**
 * Server errors a second try can clear: mai, 2026-11-12, gemini-nano-banana-2.1 answered one ordinary prompt with
 * 500 INTERNAL ("Internal error encountered.") after 14 s, and the same request drew an image at once. A rate limit
 * (429) is not here: an immediate second try only adds to it, and the image runtime moves on to the next candidate.
 */
const TRANSIENT_STATUSES: ReadonlySet<number> = new Set([500, 502, 503, 504]);
/** The pause before that one retry. */
const TRANSIENT_RETRY_DELAY_MS = 500;
const DEFAULT_OUTPUT_MIME = "image/png";
const GOOGLE_SUPPORTED_SIZES = ["1024x1024", "1024x1536", "1536x1024", "1024x1792", "1792x1024"] as const;
const GOOGLE_SUPPORTED_ASPECT_RATIOS = [
  "1:1",
  "2:3",
  "3:2",
  "3:4",
  "4:3",
  "4:5",
  "5:4",
  "9:16",
  "16:9",
  "21:9",
] as const;

type GoogleInlineDataPart = {
  mimeType?: string;
  mime_type?: string;
  data?: string;
};

type GoogleResponsePart = {
  text?: string;
  thought?: boolean;
  inlineData?: GoogleInlineDataPart;
  inline_data?: GoogleInlineDataPart;
};

type GoogleGenerateImageResponse = {
  candidates?: Array<{
    finishReason?: string;
    finishMessage?: string;
    content?: {
      parts?: GoogleResponsePart[];
    };
  }>;
  promptFeedback?: { blockReason?: string };
};

/**
 * The finish reasons with which Google stops a candidate it declined to draw, from the generateContent reference's
 * FinishReason (https://aistudio.google.com/docs/api-reference/generate-content, read 2026-11-12): a safety, content,
 * recitation or personal-data filter, or "The model was expected to generate an image, but none was generated."
 * (NO_IMAGE). MAX_TOKENS, OTHER and the tool-call reasons are not refusals of the prompt, so they are not here.
 */
const REFUSAL_FINISH_REASONS: ReadonlySet<string> = new Set([
  "SAFETY",
  "RECITATION",
  "BLOCKLIST",
  "PROHIBITED_CONTENT",
  "SPII",
  "IMAGE_SAFETY",
  "IMAGE_PROHIBITED_CONTENT",
  "IMAGE_RECITATION",
  "IMAGE_OTHER",
  "NO_IMAGE",
]);

/**
 * A refusal, when Google declined the prompt: a prompt block (`promptFeedback.blockReason`, "the prompt was blocked
 * and no candidates are returned") or a candidate stopped for a refusal reason. Its message says so plainly, with
 * Google's own detail (`finishMessage`) when it gave one, so a pinned call tells the agent what to do next.
 */
function refusalOf(payload: GoogleGenerateImageResponse, model: string) {
  const blocked = payload.promptFeedback?.blockReason;
  const stopped = (payload.candidates ?? []).find(
    (candidate) => candidate.finishReason && REFUSAL_FINISH_REASONS.has(candidate.finishReason),
  );
  const reason = blocked ? `prompt blocked: ${blocked}` : stopped?.finishReason;
  if (!reason) {
    return undefined;
  }
  const detail = stopped?.finishMessage?.trim();
  const said = detail ? `: ${detail.length > 200 ? `${detail.slice(0, 200)}...` : detail}` : "";
  return imageGenerationRefusal(
    `Google declined to draw this prompt with ${model} (${reason}${said}). Reword the prompt, or choose another image model.`,
    blocked ?? stopped?.finishReason ?? "refused",
  );
}

/**
 * Why a successful reply held no image, in Google's own terms: each candidate's finish reason, a prompt block, the
 * kinds of part that came back, and the start of any text the model wrote instead. A reply with no image is otherwise
 * indistinguishable from a parser fault (mai, deploy 27, on Nano Banana 2.1).
 */
function describeMissingImage(payload: GoogleGenerateImageResponse): string {
  const candidates = payload.candidates ?? [];
  const parts = candidates.flatMap((candidate) => candidate.content?.parts ?? []);
  const kinds = parts.map((part) =>
    part.inlineData || part.inline_data
      ? "image"
      : typeof part.text === "string"
        ? part.thought
          ? "thought"
          : "text"
        : "other",
  );
  const text = parts
    .filter((part) => typeof part.text === "string" && !part.thought)
    .map((part) => part.text?.trim())
    .filter(Boolean)
    .join(" ");
  const details = [
    `${candidates.length} candidate${candidates.length === 1 ? "" : "s"}`,
    ...(payload.promptFeedback?.blockReason ? [`prompt blocked: ${payload.promptFeedback.blockReason}`] : []),
    `finishReason ${candidates.map((candidate) => candidate.finishReason ?? "none").join(", ") || "none"}`,
    `parts: ${kinds.join(", ") || "none"}`,
    ...(text ? [`text: ${JSON.stringify(text.length > 200 ? `${text.slice(0, 200)}...` : text)}`] : []),
  ];
  return details.join("; ");
}

function resolveGoogleBaseUrl(cfg: Parameters<typeof resolveApiKeyForProvider>[0]["cfg"]): string {
  const direct = cfg?.models?.providers?.google?.baseUrl?.trim();
  return direct || DEFAULT_GOOGLE_IMAGE_BASE_URL;
}

function normalizeGoogleImageModel(model: string | undefined): string {
  const trimmed = model?.trim();
  // A requested image model has had no pin or config pass: a superseded id goes as its successor.
  // With no model asked for, the catalogue's first Google image row, read now.
  const chosen = trimmed || curatedImageModelIdsForProvider("google")[0];
  if (!chosen) {
    throw new Error("The model catalogue has no Google image-generation model");
  }
  return curatedDispatchModelId("google", chosen);
}

function mapSizeToImageConfig(size: string | undefined): { aspectRatio?: string; imageSize?: "2K" | "4K" } | undefined {
  const trimmed = size?.trim();
  if (!trimmed) {
    return undefined;
  }

  const normalized = trimmed.toLowerCase();
  const mapping = new Map<string, string>([
    ["1024x1024", "1:1"],
    ["1024x1536", "2:3"],
    ["1536x1024", "3:2"],
    ["1024x1792", "9:16"],
    ["1792x1024", "16:9"],
  ]);
  const aspectRatio = mapping.get(normalized);

  const [widthRaw, heightRaw] = normalized.split("x");
  const width = Number.parseInt(widthRaw ?? "", 10);
  const height = Number.parseInt(heightRaw ?? "", 10);
  const longestEdge = Math.max(width, height);
  const imageSize = longestEdge >= 3072 ? "4K" : longestEdge >= 1536 ? "2K" : undefined;

  if (!aspectRatio && !imageSize) {
    return undefined;
  }

  return {
    ...(aspectRatio ? { aspectRatio } : {}),
    ...(imageSize ? { imageSize } : {}),
  };
}

export function buildGoogleImageGenerationProvider(): ImageGenerationProvider {
  return {
    id: "google",
    label: "Google",
    // The catalogue's Google image rows, read when asked: the first is the default.
    get defaultModel() {
      return curatedImageModelIdsForProvider("google")[0];
    },
    get models() {
      return curatedImageModelIdsForProvider("google");
    },
    capabilities: {
      generate: {
        maxCount: 4,
        supportsSize: true,
        supportsAspectRatio: true,
        supportsResolution: true,
      },
      edit: {
        enabled: true,
        maxCount: 4,
        maxInputImages: 5,
        supportsSize: true,
        supportsAspectRatio: true,
        supportsResolution: true,
      },
      geometry: {
        sizes: [...GOOGLE_SUPPORTED_SIZES],
        aspectRatios: [...GOOGLE_SUPPORTED_ASPECT_RATIOS],
        resolutions: ["1K", "2K", "4K"],
      },
      // Each image row's own narrower geometry, from the catalogue (imageGeometry), read when asked.
      get geometryByModel() {
        return Object.fromEntries(
          curatedImageModelIdsForProvider("google").flatMap((id) => {
            const geometry = curatedImageGeometry("google", id);
            return geometry
              ? [[id, { ...geometry, resolutions: geometry.resolutions?.filter(isImageGenerationResolution) }]]
              : [];
          }),
        );
      },
    },
    async generateImage(req) {
      const auth = await resolveApiKeyForProvider({
        provider: "google",
        cfg: req.cfg,
        agentDir: req.agentDir,
        store: req.authStore,
      });
      if (!auth.apiKey) {
        throw new Error("Google API key missing");
      }

      const model = normalizeGoogleImageModel(req.model);
      const baseUrl = normalizeBaseUrl(resolveGoogleBaseUrl(req.cfg), DEFAULT_GOOGLE_IMAGE_BASE_URL);
      const allowPrivate = Boolean(req.cfg?.models?.providers?.google?.baseUrl?.trim());
      const authHeaders = parseGeminiAuth(auth.apiKey);
      const headers = new Headers(authHeaders.headers);
      const imageConfig = mapSizeToImageConfig(req.size);
      const inputParts = (req.inputImages ?? []).map((image) => ({
        inlineData: {
          mimeType: image.mimeType,
          data: image.buffer.toString("base64"),
        },
      }));
      const resolvedImageConfig = {
        ...imageConfig,
        ...(req.aspectRatio?.trim() ? { aspectRatio: req.aspectRatio.trim() } : {}),
        ...(req.resolution ? { imageSize: req.resolution } : {}),
      };

      const send = () =>
        postJsonRequest({
          url: `${baseUrl}/models/${model}:generateContent`,
          headers,
          body: {
            contents: [
              {
                role: "user",
                parts: [...inputParts, { text: req.prompt }],
              },
            ],
            generationConfig: {
              responseModalities: ["TEXT", "IMAGE"],
              ...(Object.keys(resolvedImageConfig).length > 0 ? { imageConfig: resolvedImageConfig } : {}),
            },
          },
          timeoutMs: 60_000,
          fetchFn: fetch,
          allowPrivateNetwork: allowPrivate,
        });

      let { response: res, release } = await send();
      if (TRANSIENT_STATUSES.has(res.status)) {
        // Once, after a pause: the same model and prompt, so a pinned call is retried too (no model is swapped).
        await res.arrayBuffer().catch(() => undefined);
        await release();
        await new Promise((resolve) => setTimeout(resolve, TRANSIENT_RETRY_DELAY_MS));
        ({ response: res, release } = await send());
      }

      try {
        await assertOkOrThrowHttpError(res, "Google image generation failed");

        const payload = (await res.json()) as GoogleGenerateImageResponse;
        let imageIndex = 0;
        const images = (payload.candidates ?? [])
          .flatMap((candidate) => candidate.content?.parts ?? [])
          .map((part) => {
            const inline = part.inlineData ?? part.inline_data;
            const data = inline?.data?.trim();
            if (!data) {
              return null;
            }
            const mimeType = inline?.mimeType ?? inline?.mime_type ?? DEFAULT_OUTPUT_MIME;
            const extension = mimeType.includes("jpeg") ? "jpg" : (mimeType.split("/")[1] ?? "png");
            imageIndex += 1;
            return {
              buffer: Buffer.from(data, "base64"),
              mimeType,
              fileName: `image-${imageIndex}.${extension}`,
            };
          })
          .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

        if (images.length === 0) {
          const refusal = refusalOf(payload, model);
          if (refusal) {
            throw refusal;
          }
          throw new Error(
            `Google image generation response missing image data (${model}: ${describeMissingImage(payload)})`,
          );
        }

        return {
          images,
          model,
        };
      } finally {
        await release();
      }
    },
  };
}
