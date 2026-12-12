import path from "node:path";
import {
  allowsPrivateNetwork,
  assertOkOrThrowHttpError,
  normalizeBaseUrl,
  postTranscriptionRequest,
  requireTranscriptionText,
} from "./shared.js";
import type { AudioTranscriptionRequest, AudioTranscriptionResult } from "./types.js";

type OpenAiCompatibleAudioParams = AudioTranscriptionRequest & {
  defaultBaseUrl: string;
  /** The provider's transcription default from the model catalogue, read by the caller when it runs. */
  defaultModel: string | undefined;
  maxRedirects?: number;
  onErrorResponse?: (res: Response) => Promise<void>;
  /**
   * Opt in to `response_format=verbose_json` and `temperature=0` on Whisper-compatible
   * endpoints (Groq / Player One Voice) so segments flagged by the model's own acoustic
   * `no_speech_prob` / `avg_logprob` signals can be dropped. Never enable on models such
   * as `gpt-transcribe` that only support plain `json`.
   */
  verboseJson?: boolean;
};

export type WhisperVerboseSegment = {
  text?: string;
  no_speech_prob?: number;
  avg_logprob?: number;
  compression_ratio?: number;
};

export type WhisperVerboseResponse = {
  text?: string;
  segments?: WhisperVerboseSegment[];
};

const WHISPER_NO_SPEECH_HARD_THRESHOLD = 0.8;
const WHISPER_NO_SPEECH_THRESHOLD = 0.6;
const WHISPER_LOW_LOGPROB_THRESHOLD = -1.0;

/**
 * Acoustic-only Whisper segment filter (no word or phrase list).
 * Drops segments whose model-reported `no_speech_prob` marks them as silence/non-speech.
 * Falls back cleanly to `payload.text` when an endpoint or proxy returns plain JSON without `segments`.
 */
export function extractWhisperVerboseTranscript(payload: WhisperVerboseResponse): {
  text: string | undefined;
  droppedSegments: number;
  usedSegments: boolean;
} {
  if (!Array.isArray(payload.segments) || payload.segments.length === 0) {
    return {
      text: payload.text?.trim() || undefined,
      droppedSegments: 0,
      usedSegments: false,
    };
  }
  const kept: string[] = [];
  let droppedSegments = 0;
  for (const seg of payload.segments) {
    const noSpeech = typeof seg?.no_speech_prob === "number" ? seg.no_speech_prob : undefined;
    const avgLogprob = typeof seg?.avg_logprob === "number" ? seg.avg_logprob : undefined;
    const isNoSpeech =
      noSpeech !== undefined &&
      (noSpeech >= WHISPER_NO_SPEECH_HARD_THRESHOLD ||
        (noSpeech >= WHISPER_NO_SPEECH_THRESHOLD &&
          avgLogprob !== undefined &&
          avgLogprob < WHISPER_LOW_LOGPROB_THRESHOLD));
    if (isNoSpeech) {
      droppedSegments += 1;
      continue;
    }
    const piece = typeof seg?.text === "string" ? seg.text.trim() : "";
    if (piece) {
      kept.push(piece);
    }
  }
  return {
    text: kept.join(" ").trim(),
    droppedSegments,
    usedSegments: true,
  };
}

function resolveModel(model: string | undefined, fallback: string | undefined): string {
  const resolved = model?.trim() || fallback;
  if (!resolved) {
    throw new Error(
      "No transcription model: none is configured and the model catalogue names none for this provider; set one in tools.media.audio",
    );
  }
  return resolved;
}

export async function transcribeOpenAiCompatibleAudio(
  params: OpenAiCompatibleAudioParams,
): Promise<AudioTranscriptionResult> {
  const fetchFn = params.fetchFn ?? fetch;
  const baseUrl = normalizeBaseUrl(params.baseUrl, params.defaultBaseUrl);
  const allowPrivate = allowsPrivateNetwork(baseUrl, params.defaultBaseUrl);
  const url = `${baseUrl}/audio/transcriptions`;

  const model = resolveModel(params.model, params.defaultModel);
  const form = new FormData();
  const fileName = params.fileName?.trim() || path.basename(params.fileName) || "audio";
  const bytes = new Uint8Array(params.buffer);
  const blob = new Blob([bytes], {
    type: params.mime ?? "application/octet-stream",
  });
  form.append("file", blob, fileName);
  form.append("model", model);
  if (params.verboseJson) {
    form.append("response_format", "verbose_json");
    form.append("temperature", "0");
  }
  if (params.language?.trim()) {
    form.append("language", params.language.trim());
  }
  if (params.prompt?.trim()) {
    form.append("prompt", params.prompt.trim());
  }

  const headers = new Headers(params.headers);
  if (!headers.has("authorization")) {
    headers.set("authorization", `Bearer ${params.apiKey}`);
  }

  const { response: res, release } = await postTranscriptionRequest({
    url,
    headers,
    body: form,
    timeoutMs: params.timeoutMs,
    fetchFn,
    allowPrivateNetwork: allowPrivate,
    ...(params.maxRedirects !== undefined ? { maxRedirects: params.maxRedirects } : {}),
  });

  try {
    if (!res.ok && params.onErrorResponse) {
      await params.onErrorResponse(res);
    }
    await assertOkOrThrowHttpError(res, "Audio transcription failed");

    const payload = (await res.json()) as WhisperVerboseResponse;
    if (params.verboseJson) {
      const extracted = extractWhisperVerboseTranscript(payload);
      if (extracted.usedSegments) {
        return { text: extracted.text ?? "", model };
      }
    }
    const text = requireTranscriptionText(payload.text, "Audio transcription response missing text");
    return { text, model };
  } finally {
    await release();
  }
}
