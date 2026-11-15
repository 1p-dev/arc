import { curatedDefaultFor, curatedProviderIds, curatedRowsForProvider } from "../catalog/curated-models.js";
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
/**
 * The model that transcribes audio for `provider`, read from the catalogue in
 * hand when it is needed: its `transcription` default (a transcription row), or
 * for a provider that transcribes with a chat model (Google's Gemini) its
 * `audio-description` default. Undefined for a provider the catalogue names
 * none for; its media provider then uses its own.
 */
export function defaultAudioModelFor(provider: string): string | undefined {
  return curatedDefaultFor(provider, "transcription") ?? curatedDefaultFor(provider, "audio-description");
}

/**
 * The model that describes an image for `provider`, read from the catalogue in
 * hand when it is needed: the row the provider's file marks as its
 * `image-description` default, else its recommended row when that takes
 * images, so a catalogue promotion moves image description with it. Undefined
 * for a provider the catalogue does not curate; its config names its own.
 */
export function defaultImageModelFor(provider: string): string | undefined {
  const marked = curatedDefaultFor(provider, "image-description");
  if (marked) {
    return marked;
  }
  const recommended = curatedRowsForProvider(provider).find((row) => row.recommended === true);
  return recommended?.input.includes("image") ? recommended.id : undefined;
}
/** The model that describes a video for `provider`: the row its catalogue file marks as its `video-description` default. */
export function defaultVideoModelFor(provider: string): string | undefined {
  return curatedDefaultFor(provider, "video-description");
}

const DEFAULT_MODEL_FOR: Record<MediaUnderstandingCapability, (provider: string) => string | undefined> = {
  image: defaultImageModelFor,
  audio: defaultAudioModelFor,
  video: defaultVideoModelFor,
};

/** The catalogue's model for a media job on `provider`: the row a configured entry that names no model stands for. */
export function defaultMediaModelFor(capability: MediaUnderstandingCapability, provider: string): string | undefined {
  return DEFAULT_MODEL_FOR[capability](provider);
}

/**
 * The catalogue's providers for a media job, in catalogue order: those whose
 * file names a model for it (above). The kind lists' default order is built
 * from these (media-kind.ts), and a test holds every provider here to an
 * adapter (defaults.test.ts). Read from the catalogue in hand when needed.
 */
export function catalogueMediaProviders(capability: MediaUnderstandingCapability): string[] {
  return curatedProviderIds().filter((provider) => DEFAULT_MODEL_FOR[capability](provider) !== undefined);
}

export const CLI_OUTPUT_MAX_BUFFER = 5 * MB;
export const DEFAULT_MEDIA_CONCURRENCY = 2;

/**
 * Minimum audio file size in bytes below which transcription is skipped.
 * Files smaller than this threshold are almost certainly empty or corrupt
 * and would cause unhelpful API errors from Whisper/transcription providers.
 */
export const MIN_AUDIO_FILE_BYTES = 1024;
