import { describe, expect, it, vi } from "vitest";
import { transcribeDeepgramAudio } from "../../extensions/deepgram/audio.js";
import {
  createAuthCaptureJsonFetch,
  createRequestCaptureJsonFetch,
  installPinnedHostnameTestHooks,
} from "./audio.test-helpers.js";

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

describe("transcribeDeepgramAudio", () => {
  it("respects lowercase authorization header overrides", async () => {
    const { fetchFn, getAuthHeader } = createAuthCaptureJsonFetch({
      results: { channels: [{ alternatives: [{ transcript: "ok" }] }] },
    });

    const result = await transcribeDeepgramAudio({
      buffer: Buffer.from("audio"),
      fileName: "note.mp3",
      apiKey: "test-key",
      timeoutMs: 1000,
      headers: { authorization: "Token override" },
      fetchFn,
    });

    expect(getAuthHeader()).toBe("Token override");
    expect(result.text).toBe("ok");
  });

  it("builds the expected request payload", async () => {
    const { fetchFn, getRequest } = createRequestCaptureJsonFetch({
      results: { channels: [{ alternatives: [{ transcript: "hello" }] }] },
    });

    const result = await transcribeDeepgramAudio({
      buffer: Buffer.from("audio-bytes"),
      fileName: "voice.wav",
      apiKey: "test-key",
      timeoutMs: 1234,
      baseUrl: "https://api.example.com/v1/",
      model: " ",
      language: " en ",
      mime: "audio/wav",
      headers: { "X-Custom": "1" },
      query: {
        punctuate: false,
        smart_format: true,
      },
      fetchFn,
    });
    const { url: seenUrl, init: seenInit } = getRequest();

    expect(result.model).toBe("nova-3");
    expect(result.text).toBe("hello");
    expect(seenUrl).toBe(
      "https://api.example.com/v1/listen?model=nova-3&language=en&punctuate=false&smart_format=true",
    );
    expect(seenInit?.method).toBe("POST");
    expect(seenInit?.signal).toBeInstanceOf(AbortSignal);

    const headers = new Headers(seenInit?.headers);
    expect(headers.get("authorization")).toBe("Token test-key");
    expect(headers.get("x-custom")).toBe("1");
    expect(headers.get("content-type")).toBe("audio/wav");
    expect(seenInit?.body).toBeInstanceOf(Uint8Array);
  });

  it("goes to the regional endpoint the connection chose, so EU audio stays at the EU host", async () => {
    const { fetchFn, getRequest } = createRequestCaptureJsonFetch({
      results: { channels: [{ alternatives: [{ transcript: "hallo" }] }] },
    });
    await transcribeDeepgramAudio({
      buffer: Buffer.from("audio-bytes"),
      fileName: "voice.ogg",
      apiKey: "test-key",
      timeoutMs: 1000,
      baseUrl: "https://api.eu.deepgram.com/v1",
      fetchFn,
    });
    expect(getRequest().url).toBe("https://api.eu.deepgram.com/v1/listen?model=nova-3");
  });

  it("reaches a private network only on an endpoint of the connection's own, never on Deepgram's global or regional hosts", async () => {
    posted.length = 0;
    const { fetchFn } = createRequestCaptureJsonFetch({
      results: { channels: [{ alternatives: [{ transcript: "ok" }] }] },
    });
    const call = (baseUrl?: string) =>
      transcribeDeepgramAudio({
        buffer: Buffer.from("a"),
        fileName: "a.wav",
        apiKey: "k",
        timeoutMs: 1000,
        baseUrl,
        fetchFn,
      });
    await call();
    await call("https://api.deepgram.com/v1/");
    await call("https://api.eu.deepgram.com/v1");
    await call("https://api.au.deepgram.com/v1");
    await call("https://api.in.deepgram.com/v1/");
    // An endpoint of the operator's own, a look-alike of a regional host included, is not Deepgram's.
    await call("https://api.eu.deepgram.com.proxy.example/v1");
    await call("https://deepgram-proxy.example/v1");
    expect(posted.map((entry) => entry.allowPrivateNetwork)).toEqual([false, false, false, false, false, true, true]);
  });

  it("throws when the provider response omits transcript", async () => {
    const { fetchFn } = createRequestCaptureJsonFetch({
      results: { channels: [{ alternatives: [{}] }] },
    });

    await expect(
      transcribeDeepgramAudio({
        buffer: Buffer.from("audio-bytes"),
        fileName: "voice.wav",
        apiKey: "test-key",
        timeoutMs: 1234,
        fetchFn,
      }),
    ).rejects.toThrow("Audio transcription response missing transcript");
  });
});
