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
};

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

    const payload = (await res.json()) as { text?: string };
    const text = requireTranscriptionText(payload.text, "Audio transcription response missing text");
    return { text, model };
  } finally {
    await release();
  }
}
