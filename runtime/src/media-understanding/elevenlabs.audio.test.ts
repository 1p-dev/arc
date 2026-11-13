/**
 * ElevenLabs' file transcriber (elevenlabs-provider.ts) against the shape
 * ElevenLabs documents for `POST /v1/speech-to-text`: a multipart form with
 * `model_id`, `language_code` and the file, the key in `xi-api-key`, `{ text }`
 * back, and each documented refusal read as the recording chain must read it.
 */
import { describe, expect, it, vi } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";
import { resolveFailoverReasonFromError } from "../agents/failover-error.js";
import { withFetchPreconnect } from "../test-utils/fetch-mock.js";
import { createRequestCaptureJsonFetch, installPinnedHostnameTestHooks } from "./audio.test-helpers.js";
import { elevenLabsMediaUnderstandingProvider, transcribeElevenLabsAudio } from "./elevenlabs-provider.js";
import { isExhaustedAccountFailure } from "./recording-transcriber.js";
import type { AudioTranscriptionRequest } from "./types.js";

// The real request helper, watched: what the transcriber allows it to reach.
const { posted } = vi.hoisted(() => ({ posted: [] as Array<{ allowPrivateNetwork?: boolean }> }));
vi.mock("./shared.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./shared.js")>();
  return {
    ...actual,
    postTranscriptionRequest: (params: Parameters<typeof actual.postTranscriptionRequest>[0]) => {
      posted.push({ allowPrivateNetwork: params.allowPrivateNetwork });
      return actual.postTranscriptionRequest(params);
    },
  };
});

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

/** A refusal in ElevenLabs' documented error body. */
function refusing(status: number, code: string, message: string): typeof fetch {
  return withFetchPreconnect(
    async () =>
      new Response(JSON.stringify({ detail: { type: "error", code, status: code, message } }), {
        status,
        headers: { "content-type": "application/json" },
      }),
  );
}

async function failureOf(status: number, code: string, message: string): Promise<unknown> {
  return await transcribeElevenLabsAudio(request(refusing(status, code, message))).then(
    () => undefined,
    (error: unknown) => error,
  );
}

describe("transcribeElevenLabsAudio: the request", () => {
  it("posts a multipart form to /v1/speech-to-text with the key in xi-api-key", async () => {
    const { fetchFn, getRequest } = createRequestCaptureJsonFetch({ text: "Hello.", language_code: "en" });
    await transcribeElevenLabsAudio(request(fetchFn, { language: "en", model: "scribe_v2" }));
    const { url, init } = getRequest();

    expect(url).toBe("https://api.elevenlabs.io/v1/speech-to-text");
    expect(init?.method).toBe("POST");
    const headers = new Headers(init?.headers);
    expect(headers.get("xi-api-key")).toBe("test-key");
    // ElevenLabs reads its own header; no Bearer key goes with it.
    expect(headers.get("authorization")).toBeNull();

    const form = formOf(init);
    expect(form.get("model_id")).toBe("scribe_v2");
    expect(form.get("language_code")).toBe("en");
    expect(form.get("tag_audio_events")).toBe("false");
    const file = form.get("file") as File;
    expect(file.name).toBe("recording.webm");
    expect(file.type).toBe("audio/webm");
    expect(Buffer.from(await file.arrayBuffer()).toString()).toBe("voice-note");
  });

  it("sends the model the catalogue names as ElevenLabs' transcription default when none is configured", async () => {
    const { fetchFn, getRequest } = createRequestCaptureJsonFetch({ text: "ok" });
    const result = await transcribeElevenLabsAudio(request(fetchFn));
    const expected = realCatalogue.kindDefault("transcription", "elevenlabs", "transcription").id;
    expect(formOf(getRequest().init).get("model_id")).toBe(expected);
    expect(result.model).toBe(expected);
  });

  it("sends the operator's language as language_code, and none without one so ElevenLabs detects it", async () => {
    const withLanguage = createRequestCaptureJsonFetch({ text: "Bonġu." });
    await transcribeElevenLabsAudio(request(withLanguage.fetchFn, { language: " MT " }));
    expect(formOf(withLanguage.getRequest().init).get("language_code")).toBe("mt");

    const without = createRequestCaptureJsonFetch({ text: "ok" });
    await transcribeElevenLabsAudio(request(without.fetchFn));
    expect(formOf(without.getRequest().init).get("language_code")).toBeNull();
  });

  it("goes to the connection's endpoint, a host root as the voice tools use it", async () => {
    const { fetchFn, getRequest } = createRequestCaptureJsonFetch({ text: "ok" });
    await transcribeElevenLabsAudio(request(fetchFn, { baseUrl: "https://api.eu.residency.elevenlabs.io/" }));
    expect(getRequest().url).toBe("https://api.eu.residency.elevenlabs.io/v1/speech-to-text");
  });

  it("reaches a private network only on an endpoint of the connection's own, never on ElevenLabs' public host", async () => {
    // Before phase 6 any endpoint allowed one, and the connection now always gives one.
    posted.length = 0;
    const { fetchFn } = createRequestCaptureJsonFetch({ text: "ok" });
    await transcribeElevenLabsAudio(request(fetchFn, { baseUrl: "https://api.elevenlabs.io" }));
    await transcribeElevenLabsAudio(request(fetchFn, { baseUrl: "https://api.elevenlabs.io/" }));
    await transcribeElevenLabsAudio(request(fetchFn));
    await transcribeElevenLabsAudio(request(fetchFn, { baseUrl: "https://api.eu.residency.elevenlabs.io" }));
    expect(posted.map((call) => call.allowPrivateNetwork)).toEqual([false, false, false, true]);
  });
});

describe("transcribeElevenLabsAudio: the answer", () => {
  it("returns ElevenLabs' text, trimmed, and the model it used", async () => {
    const { fetchFn } = createRequestCaptureJsonFetch({
      language_code: "en",
      language_probability: 0.98,
      text: " Call the plumber tomorrow. ",
      words: [{ text: "Call", type: "word", start: 0, end: 0.3, logprob: -0.1 }],
    });
    const result = await transcribeElevenLabsAudio(request(fetchFn, { model: "scribe_v2" }));
    expect(result).toEqual({ text: "Call the plumber tomorrow.", model: "scribe_v2" });
  });

  it("fails when ElevenLabs returns no text", async () => {
    const { fetchFn } = createRequestCaptureJsonFetch({ language_code: "en", text: "  ", words: [] });
    await expect(transcribeElevenLabsAudio(request(fetchFn))).rejects.toThrow(
      "Audio transcription response missing text",
    );
  });
});

describe("transcribeElevenLabsAudio: failures, as the recording chain reads them", () => {
  it("an account out of credits is billing, so the next provider may try", async () => {
    const error = await failureOf(402, "insufficient_credits", "You have 0 credits remaining.");
    expect(resolveFailoverReasonFromError(error)).toBe("billing");
    expect(isExhaustedAccountFailure(error)).toBe(true);
    expect(String(error)).toContain("HTTP 402");
    expect(String(error)).toContain("insufficient_credits");
  });

  it("any 402 stays billing, a library voice's paid_plan_required included", async () => {
    for (const code of ["paid_plan_required", "some_new_reason"]) {
      const error = await failureOf(402, code, "Payment required.");
      expect(resolveFailoverReasonFromError(error)).toBe("billing");
    }
  });

  it("the older quota_exceeded on a 401 is billing too, not a bad key", async () => {
    const error = await failureOf(401, "quota_exceeded", "This request exceeds your quota of 10000.");
    expect(resolveFailoverReasonFromError(error)).toBe("billing");
    expect(isExhaustedAccountFailure(error)).toBe(true);
  });

  it("a plan without the request is billing: the key works, its plan does not carry it", async () => {
    const error = await failureOf(403, "subscription_required", "Speech to text needs a paid plan.");
    expect(resolveFailoverReasonFromError(error)).toBe("billing");
    expect(isExhaustedAccountFailure(error)).toBe(true);
  });

  it("a refused key is a key fault, shown rather than passed on", async () => {
    const error = await failureOf(401, "invalid_api_key", "Invalid API key");
    expect(resolveFailoverReasonFromError(error)).toMatch(/^auth/);
    expect(isExhaustedAccountFailure(error)).toBe(false);
  });

  it("a rate limit lets the next provider try", async () => {
    const error = await failureOf(429, "rate_limit_exceeded", "Too many requests.");
    expect(resolveFailoverReasonFromError(error)).toBe("rate_limit");
    expect(isExhaustedAccountFailure(error)).toBe(true);
  });

  it("a file too large is its own failure, not an exhausted account", async () => {
    const error = await failureOf(400, "request_too_large", "The uploaded file is too large.");
    expect(String(error)).toContain("HTTP 400");
    expect(String(error)).toContain("request_too_large");
    expect(isExhaustedAccountFailure(error)).toBe(false);
  });

  it("keeps the status of a refusal whose body is not ElevenLabs' JSON", async () => {
    const fetchFn = withFetchPreconnect(async () => new Response("<html>Bad gateway</html>", { status: 502 }));
    await expect(transcribeElevenLabsAudio(request(fetchFn))).rejects.toThrow("Audio transcription failed (HTTP 502)");
  });
});

describe("elevenLabsMediaUnderstandingProvider", () => {
  it("transcribes audio, on ElevenLabs' connection like every transcriber, and describes nothing", () => {
    expect(elevenLabsMediaUnderstandingProvider).toMatchObject({ id: "elevenlabs", capabilities: ["audio"] });
    // The voice key store and its fallback were retired (one-provider-connection, phase 6).
    expect(elevenLabsMediaUnderstandingProvider).not.toHaveProperty("transcribesOnVoiceKey");
    expect(elevenLabsMediaUnderstandingProvider.describeImage).toBeUndefined();
  });
});
