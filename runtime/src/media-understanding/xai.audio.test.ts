/**
 * xAI's file transcriber (extensions/xai/media-understanding-provider.ts)
 * against the shape xAI documents for `POST /v1/stt`: a multipart form with
 * the options first and the file last, a Bearer key, `{ text }` back, and a
 * failure the recording chain reads the way it reads every provider's.
 */
import { describe, expect, it } from "vitest";
import {
  transcribeXaiAudio,
  XAI_FORMATTED_LANGUAGES,
  xaiMediaUnderstandingProvider,
} from "../../extensions/xai/media-understanding-provider.js";
import { realCatalogue } from "../../test/helpers/models.js";
import { resolveFailoverReasonFromError } from "../agents/failover-error.js";
import { withFetchPreconnect } from "../test-utils/fetch-mock.js";
import { createRequestCaptureJsonFetch, installPinnedHostnameTestHooks } from "./audio.test-helpers.js";
import { isExhaustedAccountFailure } from "./recording-transcriber.js";
import type { AudioTranscriptionRequest } from "./types.js";

installPinnedHostnameTestHooks();

/** The multipart form a request sent. */
function formOf(init: RequestInit | undefined): FormData {
  const body = init?.body;
  if (!(body instanceof FormData)) {
    throw new Error("the request sent no multipart form");
  }
  return body;
}

function request(fetchFn: typeof fetch, extra: Partial<AudioTranscriptionRequest> = {}): AudioTranscriptionRequest {
  return {
    buffer: Buffer.from("voice-note"),
    fileName: "recording.webm",
    mime: "audio/webm",
    apiKey: "test-key", // secret-scan-ok: inert fixture
    timeoutMs: 1000,
    fetchFn,
    ...extra,
  };
}

function failing(status: number, body: string): typeof fetch {
  return withFetchPreconnect(async () => new Response(body, { status }));
}

async function failureOf(status: number, body: string): Promise<unknown> {
  return await transcribeXaiAudio(request(failing(status, body))).then(
    () => undefined,
    (error: unknown) => error,
  );
}

describe("transcribeXaiAudio: the request", () => {
  it("posts a multipart form to /v1/stt with a Bearer key, options first and the file last", async () => {
    const { fetchFn, getRequest } = createRequestCaptureJsonFetch({ text: "Hello there.", language: "en" });
    await transcribeXaiAudio(request(fetchFn, { language: "en", headers: { "X-Custom": "1" } }));
    const { url, init } = getRequest();

    expect(url).toBe("https://api.x.ai/v1/stt");
    expect(init?.method).toBe("POST");
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBe("Bearer test-key");
    expect(headers.get("x-custom")).toBe("1");

    const form = formOf(init);
    expect([...form.keys()]).toEqual(["model", "language", "format", "file"]);
    const file = form.get("file") as File;
    expect(file.name).toBe("recording.webm");
    expect(file.type).toBe("audio/webm");
    expect(Buffer.from(await file.arrayBuffer()).toString()).toBe("voice-note");
  });

  it("sends the model the catalogue names as xAI's transcription default when none is configured", async () => {
    const { fetchFn, getRequest } = createRequestCaptureJsonFetch({ text: "ok" });
    const result = await transcribeXaiAudio(request(fetchFn, { model: " " }));
    const expected = realCatalogue.kindDefault("transcription", "xai", "transcription").id;
    expect(formOf(getRequest().init).get("model")).toBe(expected);
    expect(result.model).toBe(expected);
  });

  it("goes to a configured base URL", async () => {
    const { fetchFn, getRequest } = createRequestCaptureJsonFetch({ text: "ok" });
    await transcribeXaiAudio(request(fetchFn, { baseUrl: "https://xai.example.com/v1/" }));
    expect(getRequest().url).toBe("https://xai.example.com/v1/stt");
  });

  it("keeps a caller's own authorization header", async () => {
    const { fetchFn, getRequest } = createRequestCaptureJsonFetch({ text: "ok" });
    await transcribeXaiAudio(request(fetchFn, { headers: { authorization: "Bearer override" } }));
    expect(new Headers(getRequest().init?.headers).get("authorization")).toBe("Bearer override");
  });
});

describe("transcribeXaiAudio: the operator's language", () => {
  it("sends a language xAI formats in, with format on, since xAI refuses format without one", async () => {
    const { fetchFn, getRequest } = createRequestCaptureJsonFetch({ text: "Hola." });
    await transcribeXaiAudio(request(fetchFn, { language: " ES " }));
    const form = formOf(getRequest().init);
    expect(form.get("language")).toBe("es");
    expect(form.get("format")).toBe("true");
  });

  it("leaves out a language xAI does not format in, and so any format, rather than have it refused", async () => {
    // Maltese: an operator-card language (ISO 639-1) that is not on xAI's list.
    expect(XAI_FORMATTED_LANGUAGES.has("mt")).toBe(false);
    const { fetchFn, getRequest } = createRequestCaptureJsonFetch({ text: "Bonġu." });
    await transcribeXaiAudio(request(fetchFn, { language: "mt" }));
    const form = formOf(getRequest().init);
    expect(form.get("language")).toBeNull();
    expect(form.get("format")).toBeNull();
    expect([...form.keys()]).toEqual(["model", "file"]);
  });

  it("sends neither without a language, so xAI detects it", async () => {
    const { fetchFn, getRequest } = createRequestCaptureJsonFetch({ text: "ok" });
    await transcribeXaiAudio(request(fetchFn));
    const form = formOf(getRequest().init);
    expect(form.get("language")).toBeNull();
    expect(form.get("format")).toBeNull();
  });

  it("holds the 25 languages the catalogue row states", () => {
    const row = realCatalogue.kindDefault("transcription", "xai", "transcription");
    expect(row.row.tagline).toContain(`${XAI_FORMATTED_LANGUAGES.size} languages`);
  });
});

describe("transcribeXaiAudio: the answer", () => {
  it("returns xAI's text, trimmed, and the model it used", async () => {
    const { fetchFn } = createRequestCaptureJsonFetch({
      text: "  Buy milk on the way home.  ",
      language: "en",
      duration: 2.4,
      words: [{ text: "Buy", start: 0, end: 0.2 }],
    });
    const result = await transcribeXaiAudio(request(fetchFn, { model: "grok-voice-transcribe-2.0" }));
    expect(result).toEqual({ text: "Buy milk on the way home.", model: "grok-voice-transcribe-2.0" });
  });

  it("fails when xAI returns no text", async () => {
    const { fetchFn } = createRequestCaptureJsonFetch({ text: "", duration: 1 });
    await expect(transcribeXaiAudio(request(fetchFn))).rejects.toThrow("Audio transcription response missing text");
  });
});

describe("transcribeXaiAudio: failures, as the recording chain reads them", () => {
  it("a refused key is an auth failure, which is shown rather than passed on", async () => {
    const error = await failureOf(401, JSON.stringify({ error: "Incorrect API key provided" }));
    expect(String(error)).toContain("HTTP 401");
    expect(resolveFailoverReasonFromError(error)).toMatch(/^auth/);
    expect(isExhaustedAccountFailure(error)).toBe(false);
  });

  it("an account out of credits, or rate limited, lets the next provider try", async () => {
    // The refusal xAI gave an empty account on mai (failover-matches.ts, 2026-08-31).
    const credits = await failureOf(
      403,
      JSON.stringify({ error: "You have run out of credits or need a Grok subscription." }),
    );
    expect(resolveFailoverReasonFromError(credits)).toBe("billing");
    expect(isExhaustedAccountFailure(credits)).toBe(true);

    const limited = await failureOf(429, JSON.stringify({ error: "Too many requests" }));
    expect(resolveFailoverReasonFromError(limited)).toBe("rate_limit");
    expect(isExhaustedAccountFailure(limited)).toBe(true);
  });

  it("a file over xAI's limit is its own failure, not an exhausted account", async () => {
    const error = await failureOf(413, JSON.stringify({ error: "File exceeds 500 MB" }));
    expect(String(error)).toContain("HTTP 413");
    expect(String(error)).toContain("File exceeds 500 MB");
    expect(isExhaustedAccountFailure(error)).toBe(false);
  });
});

describe("xaiMediaUnderstandingProvider", () => {
  it("transcribes audio and describes nothing", () => {
    expect(xaiMediaUnderstandingProvider).toMatchObject({ id: "xai", capabilities: ["audio"] });
    expect(xaiMediaUnderstandingProvider.describeImage).toBeUndefined();
    // xAI connects under Providers: no voice key stands in for its account.
    expect(xaiMediaUnderstandingProvider.transcribesOnVoiceKey).toBeUndefined();
  });
});
