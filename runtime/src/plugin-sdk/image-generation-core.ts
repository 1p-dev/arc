// Shared image-generation implementation helpers for bundled and third-party plugins.

export type { ImageGenerationProviderPlugin } from "../plugins/types.js";
export type {
  GeneratedImageAsset,
  ImageGenerationAuth,
  ImageGenerationConnection,
  ImageGenerationProvider,
  ImageGenerationResolution,
  ImageGenerationRequest,
  ImageGenerationResult,
  ImageGenerationSourceImage,
} from "../image-generation/types.js";
// An adapter's key and endpoint: the connection the runtime resolved (plan one-provider-connection, phase 5).
export { imageConnection } from "../image-generation/connection.js";
export type { ImageGenerationRefusal } from "../image-generation/refusal.js";
export {
  IMAGE_GENERATION_REFUSED,
  imageGenerationRefusal,
  isImageGenerationRefusal,
} from "../image-generation/refusal.js";

export { normalizeGoogleModelId } from "../agents/model-id-normalization.js";
export { parseGeminiAuth } from "../infra/gemini-auth.js";
export { openaiDefaultImageModel } from "../plugins/provider-model-defaults.js";
