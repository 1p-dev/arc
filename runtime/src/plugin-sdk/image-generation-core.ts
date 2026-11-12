// Shared image-generation implementation helpers for bundled and third-party plugins.

export type { ImageGenerationProviderPlugin } from "../plugins/types.js";
export type {
  GeneratedImageAsset,
  ImageGenerationProvider,
  ImageGenerationResolution,
  ImageGenerationRequest,
  ImageGenerationResult,
  ImageGenerationSourceImage,
} from "../image-generation/types.js";
export type { ImageGenerationRefusal } from "../image-generation/refusal.js";
export {
  IMAGE_GENERATION_REFUSED,
  imageGenerationRefusal,
  isImageGenerationRefusal,
} from "../image-generation/refusal.js";

export { resolveApiKeyForProvider } from "../agents/model-auth.js";
export { normalizeGoogleModelId } from "../agents/model-id-normalization.js";
export { parseGeminiAuth } from "../infra/gemini-auth.js";
export { openaiDefaultImageModel } from "../plugins/provider-model-defaults.js";
