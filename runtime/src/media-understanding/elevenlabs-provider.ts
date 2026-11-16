import { FailoverError } from "../agents/failover-error.js";
import { curatedDefaultFor } from "../catalog/curated-models.js";
import {
  classifyElevenLabsFailure,
  ELEVENLABS_DEFAULT_BASE_URL,
  type ElevenLabsFailure,
  readElevenLabsFailure,
} from "../voice/elevenlabs-api.js";
import {
  allowsPrivateNetwork,
  normalizeBaseUrl,
  postTranscriptionRequest,
  requireTranscriptionText,
} from "./shared.js";
import type { AudioTranscriptionRequest, AudioTranscriptionResult, MediaUnderstandingProvider } from "./types.js";

/**
 * ElevenLabs' speech to text for files, Scribe (API reference, "Create
 * transcript", read 2026-09-26): `POST https://api.elevenlabs.io/v1/speech-to-text`,
 * `multipart/form-data`, the key in `xi-api-key`, the model in `model_id`, and
 * `language_code`, "An ISO-639-1 or ISO-639-3 language_code corresponding to
 * the language of the audio file", predicted when absent. The answer is
 * `{ language_code, language_probability, text, words }`.
 *
 * Runtime-owned rather than in extensions/elevenlabs, like the rest of
 * ElevenLabs' voice stack, whose failures are read by the one ElevenLabs
 * failure reader (voice/elevenlabs-api.ts). The key and the endpoint are
 * ElevenLabs' connection's (provider-connection.ts; plan
 * one-provider-connection, phase 6); the endpoint is a host root, as
 * KNOWN_PROVIDERS gives it.
 */

/** The configured model, else the model catalogue's ElevenLabs transcription default, read when a request runs. */
function resolveModel(model?: string): string {
  const resolved = model?.trim() || curatedDefaultFor("elevenlabs", "transcription");
  if (!resolved) {
    throw new Error(
      "No ElevenLabs transcription model: none is configured and the model catalogue names none; set one in tools.media.audio",
    );
  }
  return resolved;
}

/**
 * A failed transcription as the recording chain reads it. An account out of
 * credits, on a plan without the request, or answered with any 402, is a
 * billing failure, so the next provider may try (ElevenLabs has answered an
 * empty account with a 400 or a 401, which read by status alone is a bad
 * request or a bad key). Anything else keeps ElevenLabs' status and code for
 * the failover reader, as every provider's failure does.
 */
function transcriptionFailure(failure: ElevenLabsFailure): Error {
  const detail = [failure.code, failure.message].filter(Boolean).join(": ");
  const message = `Audio transcription failed (HTTP ${failure.status})${detail ? `: ${detail}` : ""}`;
  if (classifyElevenLabsFailure(failure) === "other" && failure.status !== 402) {
    return new Error(message);
  }
  return new FailoverError(message, {
    reason: "billing",
    provider: "elevenlabs",
    status: failure.status,
    ...(failure.code ? { code: failure.code } : {}),
  });
}

type ElevenLabsTranscriptResponse = { text?: string };

export async function transcribeElevenLabsAudio(params: AudioTranscriptionRequest): Promise<AudioTranscriptionResult> {
  const fetchFn = params.fetchFn ?? fetch;
  const baseUrl = normalizeBaseUrl(params.baseUrl, ELEVENLABS_DEFAULT_BASE_URL);
  // A private network only on an endpoint of the connection's own, never ElevenLabs' public host.
  const allowPrivate = allowsPrivateNetwork(params.baseUrl ?? "", ELEVENLABS_DEFAULT_BASE_URL);
  const model = resolveModel(params.model);

  const form = new FormData();
  form.append("model_id", model);
  const language = params.language?.trim().toLowerCase();
  if (language) {
    form.append("language_code", language);
  }
  // The message is what was said: no "(laughter)" or "(footsteps)" in it.
  form.append("tag_audio_events", "false");
  form.append(
    "file",
    new Blob([new Uint8Array(params.buffer)], { type: params.mime ?? "application/octet-stream" }),
    params.fileName?.trim() || "audio",
  );

  const headers = new Headers(params.headers);
  if (!headers.has("xi-api-key")) {
    headers.set("xi-api-key", params.apiKey);
  }

  const { response: res, release } = await postTranscriptionRequest({
    url: `${baseUrl}/v1/speech-to-text`,
    headers,
    body: form,
    timeoutMs: params.timeoutMs,
    fetchFn,
    allowPrivateNetwork: allowPrivate,
  });

  try {
    if (!res.ok) {
      throw transcriptionFailure(await readElevenLabsFailure(res));
    }
    const payload = (await res.json()) as ElevenLabsTranscriptResponse;
    const text = requireTranscriptionText(payload.text, "Audio transcription response missing text");
    return { text, model };
  } finally {
    await release();
  }
}

export const elevenLabsMediaUnderstandingProvider: MediaUnderstandingProvider = {
  id: "elevenlabs",
  capabilities: ["audio"],
  transcribeAudio: transcribeElevenLabsAudio,
};
