import { describe, expect, it } from "vitest";
import { transcribeOpenAiAudio } from "../../extensions/openai/media-understanding-provider.js";
import { realCatalogue } from "../../test/helpers/models.js";
import {
  createAuthCaptureJsonFetch,
  createRequestCaptureJsonFetch,
  installPinnedHostnameTestHooks,
} from "./audio.test-helpers.js";
import { extractWhisperVerboseTranscript, transcribeOpenAiCompatibleAudio } from "./openai-compatible-audio.js";

installPinnedHostnameTestHooks();

describe("transcribeOpenAiAudio", () => {
  it("respects lowercase authorization header overrides", async () => {
    const { fetchFn, getAuthHeader } = createAuthCaptureJsonFetch({ text: "ok" });

    const result = await transcribeOpenAiAudio({
      buffer: Buffer.from("audio"),
      fileName: "note.mp3",
      apiKey: "test-key",
      timeoutMs: 1000,
      headers: { authorization: "Bearer override" },
      fetchFn,
    });

    expect(getAuthHeader()).toBe("Bearer override");
    expect(result.text).toBe("ok");
  });

  it("builds the expected request payload", async () => {
    const { fetchFn, getRequest } = createRequestCaptureJsonFetch({ text: "hello" });

    const result = await transcribeOpenAiAudio({
      buffer: Buffer.from("audio-bytes"),
      fileName: "voice.wav",
      apiKey: "test-key",
      timeoutMs: 1234,
      baseUrl: "https://api.example.com/v1/",
      model: " ",
      language: " en ",
      prompt: " hello ",
      mime: "audio/wav",
      headers: { "X-Custom": "1" },
      fetchFn,
    });
    const { url: seenUrl, init: seenInit } = getRequest();
    // A blank model takes the catalogue's OpenAI file transcription default.
    const fileDefault = realCatalogue.kindDefault("transcription", "openai", "transcription").id;

    expect(result.model).toBe(fileDefault);
    expect(result.text).toBe("hello");
    expect(seenUrl).toBe("https://api.example.com/v1/audio/transcriptions");
    expect(seenInit?.method).toBe("POST");
    expect(seenInit?.signal).toBeInstanceOf(AbortSignal);

    const headers = new Headers(seenInit?.headers);
    expect(headers.get("authorization")).toBe("Bearer test-key");
    expect(headers.get("x-custom")).toBe("1");

    const form = seenInit?.body as FormData;
    expect(form).toBeInstanceOf(FormData);
    expect(form.get("model")).toBe(fileDefault);
    expect(form.get("language")).toBe("en");
    expect(form.get("prompt")).toBe("hello");
    const file = form.get("file") as Blob | { type?: string; name?: string } | null;
    expect(file).not.toBeNull();
    if (file) {
      expect(file.type).toBe("audio/wav");
      if ("name" in file && typeof file.name === "string") {
        expect(file.name).toBe("voice.wav");
      }
    }
  });

  it("throws when the provider response omits text", async () => {
    const { fetchFn } = createRequestCaptureJsonFetch({});

    await expect(
      transcribeOpenAiAudio({
        buffer: Buffer.from("audio-bytes"),
        fileName: "voice.wav",
        apiKey: "test-key",
        timeoutMs: 1234,
        fetchFn,
      }),
    ).rejects.toThrow("Audio transcription response missing text");
  });

  it("does not send verbose_json on OpenAI gpt-transcribe requests", async () => {
    const { fetchFn, getRequest } = createRequestCaptureJsonFetch({ text: "hello" });

    await transcribeOpenAiAudio({
      buffer: Buffer.from("audio-bytes"),
      fileName: "voice.wav",
      apiKey: "test-key",
      timeoutMs: 1234,
      fetchFn,
    });
    const form = getRequest().init?.body as FormData;
    expect(form.get("response_format")).toBeNull();
    expect(form.get("temperature")).toBeNull();
  });
});

describe("Whisper verbose_json no-speech segment gate (T-1212)", () => {
  it("drops trailing hallucinated segments flagged by high no_speech_prob", async () => {
    const { fetchFn, getRequest } = createRequestCaptureJsonFetch({
      text: "Does that make sense? Thank you.",
      segments: [
        { text: " Does that make sense?", no_speech_prob: 0.04, avg_logprob: -0.22 },
        { text: " Thank you.", no_speech_prob: 0.91, avg_logprob: -0.85 },
      ],
    });

    const result = await transcribeOpenAiCompatibleAudio({
      buffer: Buffer.from("audio-bytes"),
      fileName: "chunk.webm",
      apiKey: "test-key",
      timeoutMs: 1234,
      defaultBaseUrl: "https://api.groq.com/openai/v1",
      defaultModel: "whisper-large-v3-turbo",
      verboseJson: true,
      fetchFn,
    });

    const form = getRequest().init?.body as FormData;
    expect(form.get("response_format")).toBe("verbose_json");
    expect(form.get("temperature")).toBe("0");
    expect(result.text).toBe("Does that make sense?");
  });

  it("keeps a genuinely spoken 'Thank you.' or 'Okay.' when no_speech_prob is low (no word filter)", () => {
    const res = extractWhisperVerboseTranscript({
      text: "Thank you. Okay.",
      segments: [
        { text: " Thank you.", no_speech_prob: 0.03, avg_logprob: -0.18 },
        { text: " Okay.", no_speech_prob: 0.08, avg_logprob: -0.25 },
      ],
    });
    expect(res).toEqual({ text: "Thank you. Okay.", droppedSegments: 0, usedSegments: true });
  });

  it("drops moderate no_speech_prob segments with low avg_logprob and returns empty text when all segments are non-speech", async () => {
    const { fetchFn } = createRequestCaptureJsonFetch({
      text: "Okay.",
      segments: [{ text: " Okay.", no_speech_prob: 0.68, avg_logprob: -1.35 }],
    });

    const result = await transcribeOpenAiCompatibleAudio({
      buffer: Buffer.from("audio-bytes"),
      fileName: "silent-tail.webm",
      apiKey: "test-key",
      timeoutMs: 1234,
      defaultBaseUrl: "https://api.groq.com/openai/v1",
      defaultModel: "whisper-large-v3-turbo",
      verboseJson: true,
      fetchFn,
    });
    expect(result.text).toBe("");
  });

  it("falls back cleanly to payload.text when an endpoint or proxy returns plain JSON without segments", async () => {
    const { fetchFn } = createRequestCaptureJsonFetch({ text: "plain proxy answer" });

    const result = await transcribeOpenAiCompatibleAudio({
      buffer: Buffer.from("audio-bytes"),
      fileName: "note.ogg",
      apiKey: "test-key",
      timeoutMs: 1234,
      defaultBaseUrl: "https://api.groq.com/openai/v1",
      defaultModel: "whisper-large-v3-turbo",
      verboseJson: true,
      fetchFn,
    });
    expect(result.text).toBe("plain proxy answer");
  });
});
