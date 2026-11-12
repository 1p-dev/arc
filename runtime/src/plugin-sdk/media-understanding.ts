// Public media-understanding helpers and types for provider plugins.

export type {
  AudioTranscriptionRequest,
  AudioTranscriptionResult,
  ImageDescriptionRequest,
  ImageDescriptionResult,
  ImagesDescriptionInput,
  ImagesDescriptionRequest,
  ImagesDescriptionResult,
  MediaUnderstandingProvider,
  VideoDescriptionRequest,
  VideoDescriptionResult,
} from "../media-understanding/types.js";

export { describeImageWithModel, describeImagesWithModel } from "../media-understanding/image-runtime.js";
export { transcribeOpenAiCompatibleAudio } from "../media-understanding/openai-compatible-audio.js";
export {
  allowsPrivateNetwork,
  assertOkOrThrowHttpError,
  normalizeBaseUrl,
  postJsonRequest,
  postTranscriptionRequest,
  requireTranscriptionText,
} from "../media-understanding/shared.js";
// Deliberately NOT re-exported here: deepgramMediaUnderstandingProvider and
// groqMediaUnderstandingProvider. This barrel is imported by provider plugins
// for the two image helpers above, and re-exporting another extension from it
// pulls that whole extension -- and its native dependencies -- into every one
// of them. The only consumers import those providers directly from
// ../../extensions/<id>/media-understanding-provider.js, which is where an
// extension-owned symbol belongs.
