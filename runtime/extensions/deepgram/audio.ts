import { curatedDefaultFor } from "player-one/plugin-sdk/curated-models";
import type { AudioTranscriptionRequest, AudioTranscriptionResult } from "player-one/plugin-sdk/media-understanding";
import {
  allowsPrivateNetwork,
  assertOkOrThrowHttpError,
  normalizeBaseUrl,
  postTranscriptionRequest,
  requireTranscriptionText,
} from "player-one/plugin-sdk/media-understanding";

export const DEFAULT_DEEPGRAM_AUDIO_BASE_URL = "https://api.deepgram.com/v1";
/**
 * Deepgram's own endpoints: the global one and its regional ones, which the
 * Providers card offers (the core's known-providers.ts, pinned to this list by
 * its test). A connection on any of them reaches Deepgram's public API, so it
 * gets no private-network allowance; only an endpoint of the operator's own
 * (a proxy on their network) does.
 */
export const DEEPGRAM_AUDIO_BASE_URLS: readonly string[] = [
  DEFAULT_DEEPGRAM_AUDIO_BASE_URL,
  "https://api.eu.deepgram.com/v1",
  "https://api.au.deepgram.com/v1",
  "https://api.in.deepgram.com/v1",
];
/** The configured model, else the model catalogue's Deepgram transcription default, read when a request runs. */
function resolveModel(model?: string): string {
  const resolved = model?.trim() || curatedDefaultFor("deepgram", "transcription");
  if (!resolved) {
    throw new Error(
      "No Deepgram transcription model: none is configured and the model catalogue names none; set one in tools.media.audio",
    );
  }
  return resolved;
}

type DeepgramTranscriptResponse = {
  results?: {
    channels?: Array<{
      alternatives?: Array<{
        transcript?: string;
      }>;
    }>;
  };
};

export async function transcribeDeepgramAudio(params: AudioTranscriptionRequest): Promise<AudioTranscriptionResult> {
  const fetchFn = params.fetchFn ?? fetch;
  const baseUrl = normalizeBaseUrl(params.baseUrl, DEFAULT_DEEPGRAM_AUDIO_BASE_URL);
  const allowPrivate = DEEPGRAM_AUDIO_BASE_URLS.every((own) => allowsPrivateNetwork(baseUrl, own));
  const model = resolveModel(params.model);

  const url = new URL(`${baseUrl}/listen`);
  url.searchParams.set("model", model);
  if (params.language?.trim()) {
    url.searchParams.set("language", params.language.trim());
  }
  if (params.query) {
    for (const [key, value] of Object.entries(params.query)) {
      if (value === undefined) {
        continue;
      }
      url.searchParams.set(key, String(value));
    }
  }

  const headers = new Headers(params.headers);
  if (!headers.has("authorization")) {
    headers.set("authorization", `Token ${params.apiKey}`);
  }
  if (!headers.has("content-type")) {
    headers.set("content-type", params.mime ?? "application/octet-stream");
  }

  const body = new Uint8Array(params.buffer);
  const { response: res, release } = await postTranscriptionRequest({
    url: url.toString(),
    headers,
    body,
    timeoutMs: params.timeoutMs,
    fetchFn,
    allowPrivateNetwork: allowPrivate,
  });

  try {
    await assertOkOrThrowHttpError(res, "Audio transcription failed");

    const payload = (await res.json()) as DeepgramTranscriptResponse;
    const transcript = requireTranscriptionText(
      payload.results?.channels?.[0]?.alternatives?.[0]?.transcript,
      "Audio transcription response missing transcript",
    );
    return { text: transcript, model };
  } finally {
    await release();
  }
}
