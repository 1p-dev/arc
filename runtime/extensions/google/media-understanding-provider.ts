import { curatedDefaultFor } from "player-one/plugin-sdk/curated-models";
import {
  assertOkOrThrowHttpError,
  describeImageWithModel,
  describeImagesWithModel,
  allowsPrivateNetwork,
  normalizeBaseUrl,
  postJsonRequest,
  type AudioTranscriptionRequest,
  type AudioTranscriptionResult,
  type MediaUnderstandingProvider,
  type VideoDescriptionRequest,
  type VideoDescriptionResult,
} from "player-one/plugin-sdk/media-understanding";
import { normalizeGoogleModelId, parseGeminiAuth } from "./runtime-api.js";

export const DEFAULT_GOOGLE_AUDIO_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
export const DEFAULT_GOOGLE_VIDEO_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
const DEFAULT_GOOGLE_AUDIO_PROMPT = "Transcribe the audio.";
const DEFAULT_GOOGLE_VIDEO_PROMPT = "Describe the video.";

async function generateGeminiInlineDataText(params: {
  buffer: Buffer;
  mime?: string;
  apiKey: string;
  baseUrl?: string;
  headers?: Record<string, string>;
  model?: string;
  prompt?: string;
  timeoutMs: number;
  fetchFn?: typeof fetch;
  defaultBaseUrl: string;
  /** The model catalogue's Google default for the job, read by the caller when it runs. */
  defaultModel: string | undefined;
  defaultPrompt: string;
  defaultMime: string;
  httpErrorLabel: string;
  missingTextError: string;
}): Promise<{ text: string; model: string }> {
  const fetchFn = params.fetchFn ?? fetch;
  const baseUrl = normalizeBaseUrl(params.baseUrl, params.defaultBaseUrl);
  const allowPrivate = allowsPrivateNetwork(baseUrl, params.defaultBaseUrl);
  const model = (() => {
    const trimmed = params.model?.trim();
    if (trimmed) {
      return normalizeGoogleModelId(trimmed);
    }
    if (!params.defaultModel) {
      throw new Error(
        `${params.httpErrorLabel}: no model is configured and the model catalogue names no Google model for it; set one in tools.media`,
      );
    }
    return params.defaultModel;
  })();
  const url = `${baseUrl}/models/${model}:generateContent`;

  const authHeaders = parseGeminiAuth(params.apiKey);
  const headers = new Headers(params.headers);
  for (const [key, value] of Object.entries(authHeaders.headers)) {
    if (!headers.has(key)) {
      headers.set(key, value);
    }
  }

  const prompt = (() => {
    const trimmed = params.prompt?.trim();
    return trimmed || params.defaultPrompt;
  })();

  const body = {
    contents: [
      {
        role: "user",
        parts: [
          { text: prompt },
          {
            inline_data: {
              mime_type: params.mime ?? params.defaultMime,
              data: params.buffer.toString("base64"),
            },
          },
        ],
      },
    ],
  };

  const { response: res, release } = await postJsonRequest({
    url,
    headers,
    body,
    timeoutMs: params.timeoutMs,
    fetchFn,
    allowPrivateNetwork: allowPrivate,
  });

  try {
    await assertOkOrThrowHttpError(res, params.httpErrorLabel);

    const payload = (await res.json()) as {
      candidates?: Array<{
        content?: { parts?: Array<{ text?: string }> };
      }>;
    };
    const parts = payload.candidates?.[0]?.content?.parts ?? [];
    const text = parts
      .map((part) => part?.text?.trim())
      .filter(Boolean)
      .join("\n");
    if (!text) {
      throw new Error(params.missingTextError);
    }
    return { text, model };
  } finally {
    await release();
  }
}

/**
 * Gemini takes no language parameter, so the hint rides in the prompt: the
 * operator's language (ISO 639-1) for a voice note, which a short clip is
 * otherwise often misheard without.
 */
export function geminiAudioPrompt(prompt: string | undefined, language: string | undefined): string | undefined {
  const code = language?.trim();
  if (!code) {
    return prompt;
  }
  let name = code;
  try {
    name = new Intl.DisplayNames(["en"], { type: "language" }).of(code) ?? code;
  } catch {
    // Not a code Intl knows: the code itself still tells the model.
  }
  const base = prompt?.trim() || DEFAULT_GOOGLE_AUDIO_PROMPT;
  return `${base} The speech is in ${name === code ? code : `${name} (${code})`}; write the transcript in that language.`;
}

export async function transcribeGeminiAudio(params: AudioTranscriptionRequest): Promise<AudioTranscriptionResult> {
  const { text, model } = await generateGeminiInlineDataText({
    ...params,
    prompt: geminiAudioPrompt(params.prompt, params.language),
    defaultBaseUrl: DEFAULT_GOOGLE_AUDIO_BASE_URL,
    defaultModel: curatedDefaultFor("google", "audio-description"),
    defaultPrompt: DEFAULT_GOOGLE_AUDIO_PROMPT,
    defaultMime: "audio/wav",
    httpErrorLabel: "Audio transcription failed",
    missingTextError: "Audio transcription response missing text",
  });
  return { text, model };
}

export async function describeGeminiVideo(params: VideoDescriptionRequest): Promise<VideoDescriptionResult> {
  const { text, model } = await generateGeminiInlineDataText({
    ...params,
    defaultBaseUrl: DEFAULT_GOOGLE_VIDEO_BASE_URL,
    defaultModel: curatedDefaultFor("google", "video-description"),
    defaultPrompt: DEFAULT_GOOGLE_VIDEO_PROMPT,
    defaultMime: "video/mp4",
    httpErrorLabel: "Video description failed",
    missingTextError: "Video description response missing text",
  });
  return { text, model };
}

export const googleMediaUnderstandingProvider: MediaUnderstandingProvider = {
  id: "google",
  capabilities: ["image", "audio", "video"],
  describeImage: describeImageWithModel,
  describeImages: describeImagesWithModel,
  transcribeAudio: transcribeGeminiAudio,
  describeVideo: describeGeminiVideo,
};
