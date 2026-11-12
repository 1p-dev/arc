import { curatedDefaultFor } from "player-one/plugin-sdk/curated-models";
import {
  assertOkOrThrowHttpError,
  allowsPrivateNetwork,
  normalizeBaseUrl,
  postTranscriptionRequest,
  requireTranscriptionText,
  type AudioTranscriptionRequest,
  type AudioTranscriptionResult,
  type MediaUnderstandingProvider,
} from "player-one/plugin-sdk/media-understanding";

/**
 * xAI's speech to text for files (docs.x.ai, "Speech to Text", read 2026-09-26):
 * `POST https://api.x.ai/v1/stt`, `multipart/form-data`, `Authorization: Bearer`,
 * the option fields first and `file` last ("The `file` parameter must be
 * provided after all other parameters in the multipart form"), at most 500 MB.
 * The answer is `{ text, language, duration, words }`.
 *
 * The base is xAI's REST base (model-definitions.ts `XAI_BASE_URL`), written
 * here as the image adapter writes it, so the media registry does not load the
 * model helpers; the xAI connection's own endpoint, when it has one, reaches
 * this through the media runner (provider access seam).
 */
const DEFAULT_XAI_AUDIO_BASE_URL = "https://api.x.ai/v1";

/**
 * The languages xAI formats a transcript in, by code (the Speech to Text
 * page's table). "The model transcribes speech in any of these languages
 * regardless of the `language` parameter -- setting it enables formatting of
 * numbers, currencies, and units into their written form", with `format=true`,
 * which xAI refuses without a `language`. So the operator's language goes only
 * when it is one of these, with `format`, and recognition is xAI's own either
 * way; any other language is left out rather than sent to be refused.
 */
export const XAI_FORMATTED_LANGUAGES: ReadonlySet<string> = new Set([
  "ar",
  "cs",
  "da",
  "de",
  "en",
  "es",
  "fa",
  "fil",
  "fr",
  "hi",
  "id",
  "it",
  "ja",
  "ko",
  "mk",
  "ms",
  "nl",
  "pl",
  "pt",
  "ro",
  "ru",
  "sv",
  "th",
  "tr",
  "vi",
]);

/** The configured model, else the model catalogue's xAI transcription default, read when a request runs. */
function resolveModel(model?: string): string {
  const resolved = model?.trim() || curatedDefaultFor("xai", "transcription");
  if (!resolved) {
    throw new Error(
      "No xAI transcription model: none is configured and the model catalogue names none; set one in tools.media.audio",
    );
  }
  return resolved;
}

type XaiTranscriptResponse = { text?: string };

export async function transcribeXaiAudio(params: AudioTranscriptionRequest): Promise<AudioTranscriptionResult> {
  const fetchFn = params.fetchFn ?? fetch;
  const baseUrl = normalizeBaseUrl(params.baseUrl, DEFAULT_XAI_AUDIO_BASE_URL);
  const allowPrivate = allowsPrivateNetwork(baseUrl, DEFAULT_XAI_AUDIO_BASE_URL);
  const model = resolveModel(params.model);

  const form = new FormData();
  form.append("model", model);
  const language = params.language?.trim().toLowerCase();
  if (language && XAI_FORMATTED_LANGUAGES.has(language)) {
    form.append("language", language);
    form.append("format", "true");
  }
  // Last: xAI reads the options before the file.
  form.append(
    "file",
    new Blob([new Uint8Array(params.buffer)], { type: params.mime ?? "application/octet-stream" }),
    params.fileName?.trim() || "audio",
  );

  const headers = new Headers(params.headers);
  if (!headers.has("authorization")) {
    headers.set("authorization", `Bearer ${params.apiKey}`);
  }

  const { response: res, release } = await postTranscriptionRequest({
    url: `${baseUrl}/stt`,
    headers,
    body: form,
    timeoutMs: params.timeoutMs,
    fetchFn,
    allowPrivateNetwork: allowPrivate,
  });

  try {
    // The failure keeps xAI's status and body, which the failover reader
    // classifies as it does every provider's: 401 a key fault, 402 and xAI's
    // "run out of credits" billing, 429 a rate limit, 413 the file too large.
    await assertOkOrThrowHttpError(res, "Audio transcription failed");
    const payload = (await res.json()) as XaiTranscriptResponse;
    const text = requireTranscriptionText(payload.text, "Audio transcription response missing text");
    return { text, model };
  } finally {
    await release();
  }
}

export const xaiMediaUnderstandingProvider: MediaUnderstandingProvider = {
  id: "xai",
  capabilities: ["audio"],
  transcribeAudio: transcribeXaiAudio,
};
