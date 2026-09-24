import { curatedDefaultFor, recommendedModelForProvider } from "../catalog/curated-models.js";
import type { MediaUnderstandingCapability } from "./types.js";

const MB = 1024 * 1024;

export const DEFAULT_MAX_CHARS = 500;
export const DEFAULT_MAX_CHARS_BY_CAPABILITY: Record<MediaUnderstandingCapability, number | undefined> = {
  image: DEFAULT_MAX_CHARS,
  audio: undefined,
  video: DEFAULT_MAX_CHARS,
};
export const DEFAULT_MAX_BYTES: Record<MediaUnderstandingCapability, number> = {
  image: 10 * MB,
  audio: 20 * MB,
  video: 50 * MB,
};
export const DEFAULT_TIMEOUT_SECONDS: Record<MediaUnderstandingCapability, number> = {
  image: 60,
  audio: 60,
  video: 120,
};
export const DEFAULT_PROMPT: Record<MediaUnderstandingCapability, string> = {
  image: "Describe the image.",
  // Empty on purpose. Every audio path here is a transcription endpoint or a
  // transcription CLI, where `prompt` is not an instruction but a piece of
  // "previous transcript" the decoder continues, there to seed vocabulary
  // and style. Seeding it with the instruction "Transcribe the audio." made
  // Whisper-family models hallucinate polite caption-like filler over the
  // quiet tail of a voice note (#720: "thank you, thank you"). A configured
  // prompt (custom vocabulary, names) still passes through unchanged.
  audio: "",
  video: "Describe the video.",
};
export const DEFAULT_VIDEO_MAX_BASE64_BYTES = 70 * MB;
export const DEFAULT_AUDIO_MODELS: Record<string, string> = {
  groq: "whisper-large-v3-turbo",
  openai: "gpt-4o-mini-transcribe",
  deepgram: "nova-3",
  mistral: "voxtral-mini-latest",
};

export const AUTO_AUDIO_KEY_PROVIDERS = ["openai", "groq", "deepgram", "google", "mistral"] as const;
export const AUTO_IMAGE_KEY_PROVIDERS = [
  "openai",
  "anthropic",
  "google",
  "minimax",
  "minimax-portal",
  "zai",
  "moonshot",
] as const;
export const AUTO_VIDEO_KEY_PROVIDERS = ["google", "moonshot"] as const;
export const DEFAULT_IMAGE_MODELS: Record<string, string> = {
  openai: "gpt-5-mini",
  // The curated flagships, so a catalogue promotion moves image description with it.
  anthropic: recommendedModelForProvider("anthropic") ?? "claude-opus-5-5",
  google: recommendedModelForProvider("google") ?? "gemini-3.8-flash",
  zai: "glm-4.6v",
  // Cheapest current curated Kimi vision tier (K3 always thinks at max effort
  // -- wasteful for a short description task).
  moonshot: "kimi-k2.6",
};

/**
 * The model that describes images for `provider` when the operator has named
 * none: the catalogue row marked `defaultFor: ["image-description"]`, read
 * when asked, else the table above. MiniMax's comes only from the catalogue.
 */
export function resolveDefaultImageModel(provider: string): string | undefined {
  return curatedDefaultFor(provider, "image-description") ?? DEFAULT_IMAGE_MODELS[provider];
}

export const CLI_OUTPUT_MAX_BUFFER = 5 * MB;
export const DEFAULT_MEDIA_CONCURRENCY = 2;

/**
 * Minimum audio file size in bytes below which transcription is skipped.
 * Files smaller than this threshold are almost certainly empty or corrupt
 * and would cause unhelpful API errors from Whisper/transcription providers.
 */
export const MIN_AUDIO_FILE_BYTES = 1024;
