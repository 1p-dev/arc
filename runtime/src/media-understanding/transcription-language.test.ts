/**
 * The operator's language reaches every provider a voice note can go to, the
 * primary and each fallback, in the form the provider takes it (operator,
 * 2026-09-26: a short note came out as Icelandic). OpenAI and Deepgram are
 * pinned in their own audio tests; these are the rest: Player One Provider, Groq and
 * Mistral as the form's `language`, ElevenLabs as `language_code`, xAI as
 * `language` with `format` where xAI formats in it (recognition is xAI's own
 * either way), and Gemini, which takes no parameter, in the prompt.
 */
import { describe, expect, it } from "vitest";
import { geminiAudioPrompt, transcribeGeminiAudio } from "../../extensions/google/media-understanding-provider.js";
import { groqMediaUnderstandingProvider } from "../../extensions/groq/media-understanding-provider.js";
import { mistralMediaUnderstandingProvider } from "../../extensions/mistral/media-understanding-provider.js";
import { xaiMediaUnderstandingProvider } from "../../extensions/xai/media-understanding-provider.js";
import { PLAYER_ONE_VOICE_UPSTREAM_BASE_URL } from "../canon/player-one-voice.js";
import { createRequestCaptureJsonFetch, installPinnedHostnameTestHooks } from "./audio.test-helpers.js";
import { playerOneVoiceMediaUnderstandingProvider } from "./player-one-voice-provider.js";
import { elevenLabsMediaUnderstandingProvider } from "./elevenlabs-provider.js";
import type { AudioTranscriptionRequest } from "./types.js";

installPinnedHostnameTestHooks();

function request(fetchFn: typeof fetch, extra: Partial<AudioTranscriptionRequest> = {}): AudioTranscriptionRequest {
  return {
    buffer: Buffer.from("voice-note"),
    fileName: "recording.webm",
    mime: "audio/webm",
    apiKey: "test-key", // secret-scan-ok: inert fixture
    model: "whisper-large-v3-turbo",
    language: "mt",
    timeoutMs: 1000,
    fetchFn,
    ...extra,
  } as AudioTranscriptionRequest;
}

/** The multipart form a request sent, or undefined when it sent something else. */
function formOf(init: RequestInit | undefined): FormData | undefined {
  const body = init?.body;
  return body instanceof FormData ? body : undefined;
}

describe("the language hint on each provider's request", () => {
  it.each([
    ["Player One Provider", playerOneVoiceMediaUnderstandingProvider],
    ["Groq", groqMediaUnderstandingProvider],
    ["Mistral", mistralMediaUnderstandingProvider],
  ])("%s sends it as the form's language", async (_name, provider) => {
    const { fetchFn, getRequest } = createRequestCaptureJsonFetch({ text: "Bonġu." });
    await provider.transcribeAudio!(request(fetchFn));
    expect(formOf(getRequest().init)?.get("language")).toBe("mt");
  });

  it("ElevenLabs sends it as the form's language_code", async () => {
    const { fetchFn, getRequest } = createRequestCaptureJsonFetch({ text: "Bonġu." });
    await elevenLabsMediaUnderstandingProvider.transcribeAudio!(request(fetchFn, { model: "scribe_v2" }));
    expect(formOf(getRequest().init)?.get("language_code")).toBe("mt");
  });

  it("xAI sends a language it formats in, with format, and leaves out one it does not", async () => {
    const formatted = createRequestCaptureJsonFetch({ text: "Hola." });
    await xaiMediaUnderstandingProvider.transcribeAudio!(
      request(formatted.fetchFn, { model: "grok-voice-transcribe-2.0", language: "es" }),
    );
    expect(formOf(formatted.getRequest().init)?.get("language")).toBe("es");
    expect(formOf(formatted.getRequest().init)?.get("format")).toBe("true");

    const maltese = createRequestCaptureJsonFetch({ text: "Bonġu." });
    await xaiMediaUnderstandingProvider.transcribeAudio!(
      request(maltese.fetchFn, { model: "grok-voice-transcribe-2.0" }),
    );
    expect(formOf(maltese.getRequest().init)?.get("language")).toBeNull();
  });

  it("Player One Provider always calls the platform's endpoint, whatever a config row says", async () => {
    const { fetchFn, getRequest } = createRequestCaptureJsonFetch({ text: "ok" });
    await playerOneVoiceMediaUnderstandingProvider.transcribeAudio!(
      request(fetchFn, { baseUrl: "https://elsewhere.example.com/v1" }),
    );
    expect(getRequest().url).toBe(`${PLAYER_ONE_VOICE_UPSTREAM_BASE_URL}/audio/transcriptions`);
  });

  it("sends no language when there is none, so the provider detects it", async () => {
    const { fetchFn, getRequest } = createRequestCaptureJsonFetch({ text: "ok" });
    await groqMediaUnderstandingProvider.transcribeAudio!(request(fetchFn, { language: undefined }));
    expect(formOf(getRequest().init)?.get("language")).toBeNull();
  });

  it("Gemini gets it in the prompt, by name and code", async () => {
    const { fetchFn, getRequest } = createRequestCaptureJsonFetch({
      candidates: [{ content: { parts: [{ text: "Bonġu." }] } }],
    });
    await transcribeGeminiAudio(request(fetchFn, { model: "gemini-3-flash-preview" }));
    const raw = getRequest().init?.body;
    expect(typeof raw).toBe("string");
    const body = JSON.parse(raw as string) as {
      contents: Array<{ parts: Array<{ text?: string }> }>;
    };
    expect(body.contents[0]?.parts[0]?.text).toBe(
      "Transcribe the audio. The speech is in Maltese (mt); write the transcript in that language.",
    );
  });

  it("Gemini's prompt is unchanged without a language, and keeps a configured prompt", () => {
    expect(geminiAudioPrompt(undefined, undefined)).toBeUndefined();
    expect(geminiAudioPrompt("Transcribe verbatim.", "en")).toBe(
      "Transcribe verbatim. The speech is in English (en); write the transcript in that language.",
    );
  });
});
